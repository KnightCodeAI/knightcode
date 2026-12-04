// Every HTTP call a KnightCode Bots client makes, as one table, plus the typed client and the server-side matcher.
import { type Static, type TObject, type TProperties, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import {
	AccountSchema,
	ApprovalSchema,
	ApprovalSettingsSchema,
	BillingSchema,
	BotSchema,
	CapStateSchema,
	RuleSchema,
	TicketSchema,
	TicketStatusSchema,
	CatalogCategorySchema,
	CatalogEntrySchema,
	CatchUpSchema,
	ChannelLinkSchema,
	ChannelsSchema,
	ComputerStateSchema,
	ConnectorPermissionsSchema,
	ConversationViewSchema,
	FileKindSchema,
	FileRefSchema,
	FinanceSchema,
	GrantSchema,
	GroupSchema,
	HomeRoutingSchema,
	InboxItemSchema,
	InstructionsVersionSchema,
	MaintenanceActionSchema,
	ModelOptionSchema,
	ModelRefSchema,
	NoteSchema,
	OnboardingSchema,
	OnePasswordSchema,
	OpenWorkItemSchema,
	PageActionSchema,
	PageBlockSchema,
	PageSchema,
	PageSummarySchema,
	PasskeySchema,
	PaymentsSchema,
	SignedInDeviceSchema,
	ApiKeySchema,
	ChatAppIdSchema,
	AppAccountSchema,
	ApiTaskSchema,
	PreparationSettingsSchema,
	PreparedWorkSchema,
	ProviderConnectionSchema,
	RoutineSchema,
	ServerAuthSchema,
	CodingSettingsSchema,
	LocalModelsSchema,
	SecurityEventSchema,
	RunSchema,
	RunStatusSchema,
	SearchHitSchema,
	SignInStateSchema,
	SectionSchema,
	SignInMethodSchema,
	SkillDraftSchema,
	SkillFileUploadSchema,
	PinnedMessageSchema,
	SavedStepsSchema,
	PointedElementSchema,
	SkillRevisionSchema,
	SkillSchema,
	SkillScopeSchema,
	SourceCoverageSchema,
	SpendLimitSchema,
	TailscaleSchema,
	TaskSchema,
	TemplateSchema,
	TriggerSchema,
	UsageRowSchema,
	VaultItemSchema,
} from "./entities.ts";
import { AvatarSchema } from "./avatars.ts";
import { RecipeSchema } from "./recipe.ts";
import { TeamFileSchema } from "./team.ts";

export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE";

/** One HTTP call. Path params (`:name`) are fields of `request`; GET and DELETE send the rest as the query. */
export interface RouteDef<N extends string = string, Q extends TObject = TObject, S extends TSchema = TSchema> {
	readonly name: N;
	readonly method: HttpMethod;
	readonly path: string;
	readonly request: Q;
	readonly response: S;
}

const route = <N extends string, Q extends TObject, S extends TSchema>(
	name: N,
	method: HttpMethod,
	path: string,
	request: Q,
	response: S,
): RouteDef<N, Q, S> => ({ name, method, path, request, response });

const Id = Type.String({ minLength: 1 });
const Opt = <T extends TSchema>(schema: T) => Type.Optional(schema);
const Obj = <P extends TProperties>(properties: P) => Type.Object(properties);
const None = Obj({});
const Ok = Obj({ ok: Type.Literal(true) });
const Url = Obj({ url: Type.String(), expiresAt: Opt(Type.Number()) });

const BotFields = Type.Partial(
	Type.Pick(BotSchema, [
		"name",
		"purpose",
		"instructions",
		"model",
		"avatar",
		"approvals",
		"computerAccess",
		"notify",
		"preparation",
		"showTools",
		"disabledTools",
		"privateComputer",
		"sites",
		"caps",
		"suggestSkills",
		"finishCheck",
		"starters",
		"pinned",
		"sectionId",
	]),
).properties;
const RoutineFields = {
	...Type.Pick(RoutineSchema, [
		"name",
		"prompt",
		"triggers",
		"grant",
		"active",
		"color",
		"model",
		"note",
		"tellOnly",
		"whenBusy",
	]).properties,
	/** Null clears an end date or an outcome on update. */
	endsAt: Opt(Type.Union([Type.Number(), Type.Null()])),
	until: Opt(Type.Union([Type.String({ maxLength: 500 }), Type.Null()])),
};
const SkillFields = {
	name: Type.String({ minLength: 1 }),
	description: Type.String(),
	content: Type.String(),
	ownerOnly: Opt(Type.Boolean()),
};
const Selection = Type.Array(Type.Number());

export const ROUTES = [
	// Account, session, onboarding, search
	route("getAccount", "GET", "/api/account", None, AccountSchema),
	route(
		"updateAccount",
		"PATCH",
		"/api/account",
		Obj({
			name: Opt(Type.String()),
			timeZone: Opt(Type.String()),
			defaultModel: Opt(ModelRefSchema),
			helperModels: Opt(AccountSchema.properties.helperModels),
			favoriteModels: Opt(AccountSchema.properties.favoriteModels),
			keptOutApps: AccountSchema.properties.keptOutApps,
			usageCaps: AccountSchema.properties.usageCaps,
		}),
		AccountSchema,
	),
	route(
		"claimHandle",
		"POST",
		"/api/account/handle",
		Obj({ handle: Type.String() }),
		Obj({
			result: Type.Union([
				Type.Literal("ok"),
				Type.Literal("taken"),
				Type.Literal("invalid"),
				Type.Literal("reserved"),
			]),
		}),
	),
	route(
		"listSignInMethods",
		"GET",
		"/api/account/sign-in",
		None,
		Obj({ methods: Type.Array(SignInMethodSchema), passkeys: Type.Array(PasskeySchema) }),
	),
	route("beginPasskey", "POST", "/api/account/passkeys/options", None, Obj({ options: Type.Unknown() })),
	route(
		"addPasskey",
		"POST",
		"/api/account/passkeys",
		Obj({ name: Type.String(), response: Type.Unknown() }),
		PasskeySchema,
	),
	route("deletePasskey", "DELETE", "/api/account/passkeys/:id", Obj({ id: Id }), Ok),
	/** The devices signed in to the account, newest use first. */
	route("listDevices", "GET", "/api/account/devices", None, Obj({ devices: Type.Array(SignedInDeviceSchema) })),
	/** Signs out one device; this one is signed out with Sign out instead. */
	route("signOutDevice", "DELETE", "/api/account/devices/:id", Obj({ id: Id }), Ok),
	/** Signs out every device but this one. */
	route("signOutOtherDevices", "POST", "/api/account/devices/sign-out-others", None, Obj({ signedOut: Type.Number() })),
	/** The account's API keys, newest first. */
	route("listApiKeys", "GET", "/api/account/api-keys", None, Obj({ keys: Type.Array(ApiKeySchema) })),
	/** A new key: `key` is shown this once. */
	route(
		"createApiKey",
		"POST",
		"/api/account/api-keys",
		Obj({
			name: Type.String({ maxLength: 60 }),
			scope: Type.Union([Type.Literal("read"), Type.Literal("work")]),
			outside: Opt(Type.Boolean()),
			bots: Opt(Type.Array(Id, { maxItems: 100 })),
		}),
		Obj({ key: Type.String(), apiKey: ApiKeySchema }),
	),
	route("revokeApiKey", "DELETE", "/api/account/api-keys/:id", Obj({ id: Id }), Ok),
	/** The latest work sent through the account's keys. */
	route("listApiTasks", "GET", "/api/account/api-tasks", None, Obj({ tasks: Type.Array(ApiTaskSchema) })),
	/** For an account with a passkey: the one-time challenge its export is confirmed with. */
	route("exportChallenge", "POST", "/api/account/export/challenge", None, Obj({ challenge: Opt(Type.String()) })),
	route("exportAccount", "POST", "/api/account/export", Obj({ passkey: Opt(Type.Unknown()) }), Obj({ fileId: Id })),
	route("deleteAccount", "POST", "/api/account/delete", Obj({ confirm: Type.String() }), Ok),
	route(
		"issueTicket",
		"POST",
		"/api/tickets",
		/** "api" authorizes API calls (the desktop renderer's, which holds no session). */
		Obj({ scope: Type.Union([Type.Literal("socket"), Type.Literal("screen"), Type.Literal("api")]) }),
		Obj({ ticket: Type.String(), expiresAt: Type.Number() }),
	),
	route("getOnboarding", "GET", "/api/onboarding", None, OnboardingSchema),
	route("getCatchUp", "GET", "/api/catch-up", None, Obj({ catchUp: Type.Union([CatchUpSchema, Type.Null()]) })),
	route("search", "GET", "/api/search", Obj({ q: Type.String() }), Obj({ hits: Type.Array(SearchHitSchema) })),
	// Web Push: the server's VAPID public key, then this device's subscription; unsubscribing names the device's endpoint.
	route("getPushKey", "GET", "/api/push/key", None, Obj({ publicKey: Type.String() })),
	route("subscribePush", "POST", "/api/push", Obj({ subscription: Type.Unknown() }), Ok),
	route("unsubscribePush", "DELETE", "/api/push", Obj({ endpoint: Type.String() }), Ok),

	// Model providers and models
	route("listProviders", "GET", "/api/providers", None, Obj({ providers: Type.Array(ProviderConnectionSchema) })),
	route(
		"connectProvider",
		"POST",
		"/api/providers/:provider",
		Obj({ provider: Id, apiKey: Opt(Type.String()), env: Opt(Type.Record(Type.String(), Type.String())) }),
		ProviderConnectionSchema,
	),
	route("disconnectProvider", "DELETE", "/api/providers/:provider", Obj({ provider: Id }), Ok),
	/** A provider's sign-in from the website: it runs in the cloud while the page polls it. */
	route("beginSignIn", "POST", "/api/providers/:provider/sign-in", Obj({ provider: Id }), SignInStateSchema),
	route("readSignIn", "GET", "/api/providers/:provider/sign-in", Obj({ provider: Id }), SignInStateSchema),
	route(
		"answerSignIn",
		"POST",
		"/api/providers/:provider/sign-in/answer",
		Obj({ provider: Id, value: Id }),
		SignInStateSchema,
	),
	route("cancelSignIn", "DELETE", "/api/providers/:provider/sign-in", Obj({ provider: Id }), Ok),
	/** A short-lived, single-use enrollment the desktop requests before running a provider's sign-in locally. */
	route(
		"beginEnrollment",
		"POST",
		"/api/providers/:provider/enrollment",
		Obj({ provider: Id }),
		Obj({ token: Type.String(), expiresAt: Type.Number() }),
	),
	/** Uploads the fresh sign-in's result; the desktop's own credentials are never read or sent. */
	route(
		"completeEnrollment",
		"POST",
		"/api/providers/:provider/enrollment/:token",
		Obj({ provider: Id, token: Id, credential: Type.Unknown() }),
		ProviderConnectionSchema,
	),
	route("listModels", "GET", "/api/models", None, Obj({ models: Type.Array(ModelOptionSchema) })),

	// Bots and the sidebar
	route(
		"listBots",
		"GET",
		"/api/bots",
		Obj({ archived: Opt(Type.Boolean()) }),
		Obj({
			bots: Type.Array(BotSchema),
			groups: Type.Array(GroupSchema),
			sections: Type.Array(SectionSchema),
			/** The order of the pinned bots and groups, as the owner arranged them. Pinning is each item's own flag. */
			pins: Type.Array(Id),
		}),
	),
	route(
		"createBot",
		"POST",
		"/api/bots",
		Obj({ ...BotFields, name: Type.String({ minLength: 1 }), templateId: Opt(Id) }),
		BotSchema,
	),
	route("getBot", "GET", "/api/bots/:botId", Obj({ botId: Id }), BotSchema),
	route("updateBot", "PATCH", "/api/bots/:botId", Obj({ botId: Id, ...BotFields }), BotSchema),
	route("duplicateBot", "POST", "/api/bots/:botId/duplicate", Obj({ botId: Id }), BotSchema),
	/** Stops a coding task the bot started on its computer; nothing is pushed. */
	route("stopCodingRun", "POST", "/api/bots/:botId/coding/:runId/stop", Obj({ botId: Id, runId: Id }), Ok),
	/** A fresh start: the chat empties and the bot's context begins again. Notes, skills, files and settings stay. */
	route("clearConversation", "POST", "/api/bots/:botId/clear", Obj({ botId: Id }), Ok),
	/** The messages pinned in the bot's chat, newest pin first. */
	route("listPins", "GET", "/api/bots/:botId/pins", Obj({ botId: Id }), Obj({ pins: Type.Array(PinnedMessageSchema) })),
	/** The browser tasks the bot saved as steps, newest first. */
	route(
		"listSavedSteps",
		"GET",
		"/api/bots/:botId/saved-steps",
		Obj({ botId: Id }),
		Obj({ savedSteps: Type.Array(SavedStepsSchema) }),
	),
	route("deleteSavedSteps", "DELETE", "/api/bots/:botId/saved-steps/:id", Obj({ botId: Id, id: Id }), Ok),
	/** Ends the bot's video of its browser tab; the video is posted in its chat. */
	route("stopTabRecording", "POST", "/api/bots/:botId/recording/stop", Obj({ botId: Id }), Ok),
	/** The element on the bot's page at a spot the owner pointed at on its screen (`x`, `y` from 0 to 1 across it). */
	route(
		"pointOnScreen",
		"POST",
		"/api/bots/:botId/computer/point",
		Obj({ botId: Id, x: Type.Number({ minimum: 0, maximum: 1 }), y: Type.Number({ minimum: 0, maximum: 1 }) }),
		Obj({
			url: Opt(Type.String()),
			title: Opt(Type.String()),
			element: Opt(PointedElementSchema),
			reason: Opt(Type.String()),
		}),
	),
	/** Pins a message (again, it moves to the top); past PINS_MAX the oldest pin goes. */
	route(
		"pinMessage",
		"POST",
		"/api/bots/:botId/pins",
		Obj({ botId: Id, ...Type.Omit(PinnedMessageSchema, ["pinnedAt"]).properties }),
		Obj({ pins: Type.Array(PinnedMessageSchema) }),
	),
	route(
		"unpinMessage",
		"DELETE",
		"/api/bots/:botId/pins/:entryId",
		Obj({ botId: Id, entryId: Id }),
		Obj({ pins: Type.Array(PinnedMessageSchema) }),
	),
	route("archiveBot", "POST", "/api/bots/:botId/archive", Obj({ botId: Id }), BotSchema),
	route("restoreBot", "POST", "/api/bots/:botId/restore", Obj({ botId: Id }), BotSchema),
	route("pauseBot", "POST", "/api/bots/:botId/pause", Obj({ botId: Id }), BotSchema),
	route("resumeBot", "POST", "/api/bots/:botId/resume", Obj({ botId: Id }), BotSchema),
	route("markUnread", "POST", "/api/bots/:botId/unread", Obj({ botId: Id, unread: Type.Boolean() }), BotSchema),
	route("setPins", "PUT", "/api/pins", Obj({ itemIds: Type.Array(Id) }), Obj({ itemIds: Type.Array(Id) })),
	route(
		"setSections",
		"PUT",
		"/api/sections",
		Obj({ sections: Type.Array(SectionSchema) }),
		Obj({ sections: Type.Array(SectionSchema) }),
	),
	route(
		"listInstructionVersions",
		"GET",
		"/api/bots/:botId/instructions",
		Obj({ botId: Id }),
		Obj({ versions: Type.Array(InstructionsVersionSchema) }),
	),
	route(
		"restoreInstructions",
		"POST",
		"/api/bots/:botId/instructions/restore",
		Obj({ botId: Id, version: Type.Number() }),
		BotSchema,
	),
	route("setBotApps", "PUT", "/api/bots/:botId/apps", Obj({ botId: Id, appIds: Type.Array(Id) }), BotSchema),
	route(
		"claimBotAddress",
		"PUT",
		"/api/bots/:botId/address",
		Obj({ botId: Id, local: Type.String() }),
		Obj({
			result: Type.Union([
				Type.Literal("ok"),
				Type.Literal("taken"),
				Type.Literal("invalid"),
				Type.Literal("reserved"),
			]),
			address: Opt(Type.String()),
		}),
	),
	route("listTemplates", "GET", "/api/templates", None, Obj({ templates: Type.Array(TemplateSchema) })),
	route("exportBot", "GET", "/api/bots/:botId/recipe", Obj({ botId: Id }), RecipeSchema),
	route(
		"importRecipe",
		"POST",
		"/api/import",
		Obj({
			recipe: RecipeSchema,
			origin: Type.Union([Type.Literal("self"), Type.Literal("other")]),
			/** Indexes of the ticked items in each recipe list. */
			memory: Selection,
			sharedMemory: Selection,
			skills: Selection,
			routines: Selection,
			plugins: Selection,
			/** Start the recipe's setup skill right away (the user ticked it). Its Run setup button is added either way. */
			runSetup: Type.Boolean(),
			avatar: Opt(AvatarSchema),
			/** Recipes carry no model; omitted, the account's `defaultModel` is used, and without one the import is refused. */
			model: Opt(ModelRefSchema),
		}),
		Obj({ bot: BotSchema, unmatchedPlugins: Type.Array(Type.String()) }),
	),
	/** A group chat's bots and the group as one team file; `replaced`: secret-shaped values taken out of its text. */
	route(
		"exportTeam",
		"GET",
		"/api/groups/:groupId/team",
		Obj({ groupId: Id }),
		Obj({ team: TeamFileSchema, replaced: Type.Number() }),
	),
	/** The group's team file shared at a link (a snapshot, refreshed each time it is shared); `url` when it is shared. */
	route("getTeamLink", "GET", "/api/groups/:groupId/team/link", Obj({ groupId: Id }), Obj({ url: Opt(Type.String()) })),
	route(
		"shareTeamLink",
		"POST",
		"/api/groups/:groupId/team/link",
		Obj({ groupId: Id }),
		Obj({ url: Type.String(), replaced: Type.Number() }),
	),
	route("stopTeamLink", "DELETE", "/api/groups/:groupId/team/link", Obj({ groupId: Id }), Ok),
	/** A team file from a shared link, for New bot, Import's review. */
	route(
		"readTeamLink",
		"POST",
		"/api/teams/link",
		Obj({ url: Type.String({ minLength: 1, maxLength: 2048 }) }),
		Obj({ team: TeamFileSchema }),
	),
	/** Adds the ticked bots of a team file (`bots`: their indexes), then each of its groups whose bots all came in. */
	route(
		"importTeam",
		"POST",
		"/api/teams/import",
		Obj({ team: TeamFileSchema, bots: Selection, model: Opt(ModelRefSchema) }),
		Obj({ bots: Type.Array(BotSchema), groups: Type.Array(GroupSchema), unmatchedPlugins: Type.Array(Type.String()) }),
	),
	// The board: the account's tickets, oldest first.
	route(
		"getBoard",
		"GET",
		"/api/board",
		None,
		/** `dispatch`: the bots ready tickets with nobody on them are handed to, each when it is free. */
		Obj({ tickets: Type.Array(TicketSchema), dispatch: Opt(Type.Array(Id)) }),
	),
	route("setBoardDispatch", "PUT", "/api/board/dispatch", Obj({ botIds: Type.Array(Id, { maxItems: 50 }) }), Ok),
	route(
		"createTicket",
		"POST",
		"/api/board/tickets",
		Obj({
			title: Type.String({ minLength: 1, maxLength: 200 }),
			description: Opt(Type.String({ maxLength: 10_000 })),
			assigneeBotId: Opt(Id),
			priority: Opt(Type.Union([Type.Literal("high"), Type.Literal("normal"), Type.Literal("low")])),
			waitsOn: Opt(Type.Array(Type.String(), { maxItems: 20 })),
		}),
		TicketSchema,
	),
	/** `assigneeBotId: null` takes it off its bot. */
	route(
		"updateTicket",
		"PATCH",
		"/api/board/tickets/:id",
		Obj({
			id: Id,
			title: Opt(Type.String({ minLength: 1, maxLength: 200 })),
			description: Opt(Type.String({ maxLength: 10_000 })),
			status: Opt(TicketStatusSchema),
			assigneeBotId: Opt(Type.Union([Id, Type.Null()])),
			priority: Opt(Type.Union([Type.Literal("high"), Type.Literal("normal"), Type.Literal("low")])),
			waitsOn: Opt(Type.Array(Type.String(), { maxItems: 20 })),
		}),
		TicketSchema,
	),
	route(
		"commentTicket",
		"POST",
		"/api/board/tickets/:id/comments",
		Obj({ id: Id, text: Type.String({ minLength: 1, maxLength: 4_000 }) }),
		TicketSchema,
	),
	route("deleteTicket", "DELETE", "/api/board/tickets/:id", Obj({ id: Id }), Ok),
	route("listManagedBots", "GET", "/api/bots/:botId/managed", Obj({ botId: Id }), Obj({ bots: Type.Array(BotSchema) })),
	route(
		"setManagedBots",
		"PUT",
		"/api/bots/:botId/managed",
		Obj({ botId: Id, botIds: Type.Array(Id) }),
		Obj({ bots: Type.Array(BotSchema) }),
	),

	// Conversations, files, approvals
	route(
		"getHistory",
		"GET",
		"/api/bots/:botId/history",
		Obj({ botId: Id, before: Opt(Id), limit: Opt(Type.Number()) }),
		ConversationViewSchema,
	),
	route(
		"getGroupHistory",
		"GET",
		"/api/groups/:groupId/history",
		Obj({ groupId: Id, before: Opt(Id), limit: Opt(Type.Number()) }),
		ConversationViewSchema,
	),
	route(
		"reactInGroup",
		"POST",
		"/api/groups/:groupId/entries/:entryId/reactions",
		Obj({ groupId: Id, entryId: Id, emoji: Type.String() }),
		Ok,
	),
	/** The full exchange behind a "Messaged <bot>" or "Message from <bot>" row, read-only. */
	route(
		"getExchange",
		"GET",
		"/api/bots/:botId/exchanges/:entryId",
		Obj({ botId: Id, entryId: Id }),
		Obj({
			peerBotId: Id,
			messages: Type.Array(
				Obj({
					from: Id,
					intent: Type.Union([
						Type.Literal("request"),
						Type.Literal("question"),
						Type.Literal("status"),
						Type.Literal("result"),
					]),
					text: Type.String({ maxLength: 8000 }),
					createdAt: Type.Number(),
				}),
			),
		}),
	),
	/** A short-lived address for an MCP App panel, on the sandbox origin. */
	route("getPanelUrl", "GET", "/api/bots/:botId/entries/:entryId/panel", Obj({ botId: Id, entryId: Id }), Url),
	/** An action from an MCP App panel; it goes through the same approval policy as the model's actions. */
	route(
		"appAction",
		"POST",
		"/api/bots/:botId/entries/:entryId/app-action",
		Obj({ botId: Id, entryId: Id, action: Type.Unknown() }),
		Obj({ result: Opt(Type.Unknown()), approval: Opt(ApprovalSchema) }),
	),
	route(
		"react",
		"POST",
		"/api/bots/:botId/entries/:entryId/reactions",
		Obj({ botId: Id, entryId: Id, emoji: Type.String() }),
		Ok,
	),
	route(
		"undoSettingsChange",
		"POST",
		"/api/bots/:botId/entries/:entryId/undo",
		Obj({ botId: Id, entryId: Id }),
		BotSchema,
	),
	route(
		"saveSkillDraft",
		"POST",
		"/api/bots/:botId/entries/:entryId/save-skill",
		Obj({ botId: Id, entryId: Id, ...SkillFields }),
		SkillSchema,
	),
	route(
		"discardSkillDraft",
		"POST",
		"/api/bots/:botId/entries/:entryId/discard-skill",
		Obj({ botId: Id, entryId: Id }),
		Ok,
	),
	/**
	 * Answers a secret-request card: a value saves it to the vault (write-only; a login's value is its password, with
	 * `username`), `savedId` picks a login already saved for the site, `myself` says the owner signs in on the bot's
	 * screen, and none of them dismisses it.
	 */
	route(
		"answerSecretRequest",
		"POST",
		"/api/bots/:botId/entries/:entryId/secret",
		Obj({
			botId: Id,
			entryId: Id,
			value: Opt(Type.String({ minLength: 1 })),
			username: Opt(Type.String({ maxLength: 500 })),
			once: Opt(Type.Boolean()),
			savedId: Opt(Id),
			myself: Opt(Type.Boolean()),
		}),
		Ok,
	),
	route(
		"linkPreview",
		"GET",
		"/api/link-preview",
		Obj({ url: Type.String() }),
		Obj({
			title: Opt(Type.String()),
			description: Opt(Type.String()),
			image: Opt(Type.String()),
			site: Opt(Type.String()),
		}),
	),
	route(
		"uploadFile",
		"POST",
		"/api/files",
		Obj({
			name: Type.String(),
			mime: Type.String(),
			kind: FileKindSchema,
			botId: Opt(Id),
			/** Base64 file content. */ data: Type.String(),
		}),
		FileRefSchema,
	),
	route(
		"listFiles",
		"GET",
		"/api/files",
		Obj({ botId: Opt(Id), kind: Opt(FileKindSchema) }),
		Obj({ files: Type.Array(FileRefSchema) }),
	),
	route("deleteFile", "DELETE", "/api/files/:id", Obj({ id: Id }), Ok),
	/** Pins a file to the top of its bot's Library, or unpins it. */
	route("pinFile", "PUT", "/api/files/:id/pin", Obj({ id: Id, pinned: Type.Boolean() }), FileRefSchema),
	/** A short-lived download URL for one of the user's files. */
	route("getFile", "GET", "/api/files/:id", Obj({ id: Id }), Obj({ file: FileRefSchema, url: Type.String() })),
	route(
		"listApprovals",
		"GET",
		"/api/approvals",
		Obj({ botId: Opt(Id) }),
		Obj({ approvals: Type.Array(ApprovalSchema) }),
	),
	route(
		"answerApproval",
		"POST",
		"/api/approvals/:id",
		Obj({
			id: Id,
			decision: Type.Union([Type.Literal("allow"), Type.Literal("always"), Type.Literal("deny")]),
			/** A passkey assertion for spending approvals: its challenge is the UTF-8 bytes of the approval's digest. */
			passkey: Opt(Type.Unknown()),
		}),
		Obj({
			result: Type.Union([
				Type.Literal("ok"),
				Type.Literal("used"),
				Type.Literal("changed"),
				Type.Literal("expired"),
				Type.Literal("revoked"),
				/** "Always allow" with the Always allow list full: nothing was answered, and the card still waits. */
				Type.Literal("full"),
			]),
			approval: ApprovalSchema,
		}),
	),

	// Memory
	route("listNotes", "GET", "/api/bots/:botId/notes", Obj({ botId: Id }), Obj({ notes: Type.Array(NoteSchema) })),
	route("getNote", "GET", "/api/bots/:botId/notes/:name", Obj({ botId: Id, name: Id }), NoteSchema),
	route("deleteNote", "DELETE", "/api/bots/:botId/notes/:name", Obj({ botId: Id, name: Id }), Ok),
	/** Keeps a note written after outside text: the bot sees it from now on. */
	route("approveNote", "POST", "/api/bots/:botId/notes/:name/approve", Obj({ botId: Id, name: Id }), Ok),
	route("bringBackNote", "POST", "/api/bots/:botId/notes/:name/bring-back", Obj({ botId: Id, name: Id }), Ok),
	route(
		"shareNotes",
		"POST",
		"/api/bots/:botId/notes/share",
		Obj({ botId: Id, names: Type.Array(Id) }),
		Obj({ shared: Type.Number(), keptPrivate: Type.Number() }),
	),
	route("getSharedMemory", "GET", "/api/memory", None, Obj({ notes: Type.Array(NoteSchema), summary: Type.String() })),
	route(
		"listOpenWork",
		"GET",
		"/api/bots/:botId/open-work",
		Obj({ botId: Id }),
		Obj({ items: Type.Array(OpenWorkItemSchema) }),
	),
	route(
		"addOpenWork",
		"POST",
		"/api/bots/:botId/open-work",
		Obj({ botId: Id, text: Type.String({ minLength: 1 }) }),
		OpenWorkItemSchema,
	),
	route(
		"updateOpenWork",
		"PATCH",
		"/api/bots/:botId/open-work/:id",
		Obj({ botId: Id, id: Id, text: Opt(Type.String()), done: Opt(Type.Boolean()) }),
		OpenWorkItemSchema,
	),
	route("deleteOpenWork", "DELETE", "/api/bots/:botId/open-work/:id", Obj({ botId: Id, id: Id }), Ok),

	// The computer
	/** The shared computer; with `botId`, the computer that bot runs on (its own, when it has one). */
	route("getComputer", "GET", "/api/computer", Obj({ botId: Opt(Id) }), ComputerStateSchema),
	route(
		"getScreen",
		"POST",
		"/api/computer/screen",
		Obj({ botId: Id, mode: Type.Union([Type.Literal("view"), Type.Literal("control")]) }),
		Url,
	),
	route("setControl", "POST", "/api/computer/control", Obj({ botId: Id, take: Type.Boolean() }), ComputerStateSchema),
	route(
		"runMaintenance",
		"POST",
		"/api/computer/maintenance",
		Obj({ action: MaintenanceActionSchema, botId: Opt(Id) }),
		ComputerStateSchema,
	),
	route("getSetupScript", "GET", "/api/computer/setup", Obj({ botId: Opt(Id) }), Obj({ script: Type.String() })),
	route(
		"putSetupScript",
		"PUT",
		"/api/computer/setup",
		Obj({ script: Type.String(), botId: Opt(Id) }),
		Obj({ script: Type.String() }),
	),
	route("protectedInput", "POST", "/api/computer/protected-input", Obj({ botId: Id, value: Type.String() }), Ok),
	route(
		"startTeaching",
		"POST",
		"/api/bots/:botId/teach",
		Obj({ botId: Id, goal: Type.String({ minLength: 1 }) }),
		Obj({ sessionId: Id }),
	),
	route(
		"stopTeaching",
		"POST",
		"/api/bots/:botId/teach/:sessionId/stop",
		Obj({ botId: Id, sessionId: Id }),
		SkillDraftSchema,
	),
	/** Stops recording and drops it without drafting a skill. */
	route("discardTeaching", "POST", "/api/bots/:botId/teach/:sessionId/discard", Obj({ botId: Id, sessionId: Id }), Ok),

	// Connectors
	route(
		"listCatalog",
		"GET",
		"/api/catalog",
		Obj({ q: Opt(Type.String()), category: Opt(CatalogCategorySchema) }),
		Obj({ entries: Type.Array(CatalogEntrySchema) }),
	),
	/** The bot's own tools (not its apps', which have their own permissions), each on or off. */
	route(
		"listBotTools",
		"GET",
		"/api/bots/:botId/tools",
		Obj({ botId: Id }),
		Obj({ tools: Type.Array(Obj({ name: Type.String(), description: Type.String(), enabled: Type.Boolean() })) }),
	),
	route("getCatalogEntry", "GET", "/api/catalog/:appId", Obj({ appId: Id }), CatalogEntrySchema),
	route(
		"listAppEvents",
		"GET",
		"/api/catalog/:appId/events",
		Obj({ appId: Id }),
		Obj({ events: Type.Array(Obj({ id: Id, name: Type.String(), description: Type.String() })) }),
	),
	route(
		"connectApp",
		"POST",
		"/api/connections/:appId",
		Obj({ appId: Id, skills: Type.Boolean(), apiKey: Opt(Type.String()) }),
		Obj({ entry: CatalogEntrySchema, authorizeUrl: Opt(Type.String()) }),
	),
	route("disconnectApp", "DELETE", "/api/connections/:appId", Obj({ appId: Id }), Ok),
	/** A connected app's accounts: the main one first. */
	route(
		"listAppAccounts",
		"GET",
		"/api/connections/:appId/accounts",
		Obj({ appId: Id }),
		Obj({ accounts: Type.Array(AppAccountSchema) }),
	),
	/** Another account of a connected app: its sign-in page, or connected at once with its API key. */
	route(
		"addAppAccount",
		"POST",
		"/api/connections/:appId/accounts",
		Obj({ appId: Id, label: Type.String({ minLength: 1, maxLength: 40 }), apiKey: Opt(Type.String()) }),
		Obj({ authorizeUrl: Opt(Type.String()) }),
	),
	route(
		"renameAppAccount",
		"PATCH",
		"/api/connections/:appId/accounts/:id",
		Obj({ appId: Id, id: Id, label: Type.String({ minLength: 1, maxLength: 40 }) }),
		Ok,
	),
	route("removeAppAccount", "DELETE", "/api/connections/:appId/accounts/:id", Obj({ appId: Id, id: Id }), Ok),
	route(
		"updateConnection",
		"PATCH",
		"/api/connections/:appId",
		Obj({
			appId: Id,
			usageNote: Opt(Type.String({ maxLength: 500 })),
			permissions: Opt(ConnectorPermissionsSchema),
			/** A new name for a server the owner added themselves (its id, and so its bots' tool names, stay). */
			name: Opt(Type.String({ minLength: 1, maxLength: 60 })),
		}),
		CatalogEntrySchema,
	),
	route(
		"addCustomServer",
		"POST",
		"/api/connections",
		Obj({
			name: Type.String({ minLength: 1, maxLength: 60 }),
			url: Type.String(),
			auth: Opt(ServerAuthSchema),
			/** openapi: `url` is an OpenAPI 3 document (JSON), its operations the tools; graphql: `url` is the endpoint, its root fields the tools. */
			kind: Opt(Type.Union([Type.Literal("mcp"), Type.Literal("openapi"), Type.Literal("graphql")])),
		}),
		CatalogEntrySchema,
	),
	/** Servers the public MCP registry lists for the owner's search words (only those KnightCode can connect to). */
	route(
		"searchServerRegistry",
		"GET",
		"/api/servers/registry",
		Obj({ q: Type.String({ minLength: 2, maxLength: 100 }) }),
		Obj({
			servers: Type.Array(
				Obj({
					name: Type.String(),
					title: Type.String(),
					description: Type.String(),
					url: Type.String(),
					website: Opt(Type.String()),
				}),
			),
		}),
	),
	/** Tries a server before it is added: connects with the given sign-in and lists its tools. Nothing is saved. */
	route(
		"testServer",
		"POST",
		"/api/servers/test",
		Obj({
			url: Type.String(),
			auth: Opt(ServerAuthSchema),
			kind: Opt(Type.Union([Type.Literal("mcp"), Type.Literal("openapi"), Type.Literal("graphql")])),
		}),
		Obj({
			ok: Type.Boolean(),
			tools: Type.Array(Type.String()),
			/** The server wants an OAuth sign-in; that happens after it is added. */
			needsSignIn: Opt(Type.Boolean()),
			error: Opt(Type.String()),
		}),
	),
	/** Checks a connected server now: refreshes its tool list and health. */
	route("checkConnection", "POST", "/api/connections/:appId/check", Obj({ appId: Id }), CatalogEntrySchema),
	route("removeCustomServer", "DELETE", "/api/servers/:appId", Obj({ appId: Id }), Ok),

	// Skills
	/** Roles a bot can give a helper (start_helper's preset); each came with a connected plugin. */
	route(
		"listHelperPresets",
		"GET",
		"/api/helper-presets",
		None,
		Obj({ presets: Type.Array(Obj({ name: Type.String(), description: Type.String(), appId: Id })) }),
	),
	route(
		"listSkills",
		"GET",
		"/api/skills",
		Obj({ scope: Opt(SkillScopeSchema), botId: Opt(Id), q: Opt(Type.String()) }),
		Obj({ skills: Type.Array(SkillSchema) }),
	),
	route(
		"createSkill",
		"POST",
		"/api/skills",
		Obj({ ...SkillFields, botId: Opt(Id), files: Opt(Type.Array(SkillFileUploadSchema)) }),
		SkillSchema,
	),
	route(
		"updateSkill",
		"PATCH",
		"/api/skills/:id",
		Obj({ id: Id, ...Type.Partial(Obj(SkillFields)).properties }),
		SkillSchema,
	),
	route("deleteSkill", "DELETE", "/api/skills/:id", Obj({ id: Id }), Ok),
	/** The skill's earlier versions (the newest 20), newest first. */
	route(
		"listSkillRevisions",
		"GET",
		"/api/skills/:id/revisions",
		Obj({ id: Id }),
		Obj({ revisions: Type.Array(SkillRevisionSchema) }),
	),
	/** Puts an earlier version back; the text it replaces becomes a version too. */
	route(
		"restoreSkillRevision",
		"POST",
		"/api/skills/:id/revisions/:version/restore",
		// A path segment, so its digits.
		Obj({ id: Id, version: Type.String({ pattern: "^[0-9]{1,6}$" }) }),
		SkillSchema,
	),
	route("shareSkill", "POST", "/api/skills/:id/share", Obj({ id: Id }), SkillSchema),
	/** One of a skill's files: `text` when it is UTF-8 text, else `base64`. */
	route(
		"readSkillFile",
		"GET",
		"/api/skills/:id/file",
		Obj({ id: Id, path: Type.String() }),
		Obj({ path: Type.String(), size: Type.Number(), text: Opt(Type.String()), base64: Opt(Type.String()) }),
	),
	/** Adds a file to a skill, or replaces the one at `path`. */
	route("putSkillFile", "PUT", "/api/skills/:id/file", Obj({ id: Id, file: SkillFileUploadSchema }), SkillSchema),
	route("deleteSkillFile", "DELETE", "/api/skills/:id/file", Obj({ id: Id, path: Type.String() }), SkillSchema),
	route(
		"previewGitHubSkills",
		"POST",
		"/api/skills/github/preview",
		Obj({ url: Type.String() }),
		Obj({ skills: Type.Array(SkillDraftSchema) }),
	),
	route(
		"addGitHubSkills",
		"POST",
		"/api/skills/github",
		Obj({ url: Type.String(), names: Type.Array(Type.String()) }),
		/** `missing`: files of the added skills that could not be brought (too many, or they did not arrive). */
		Obj({ skills: Type.Array(SkillSchema), missing: Opt(Type.Number()) }),
	),

	// Routines, runs, usage
	route("listRoutines", "GET", "/api/routines", Obj({ botId: Opt(Id) }), Obj({ routines: Type.Array(RoutineSchema) })),
	route("getRoutine", "GET", "/api/routines/:id", Obj({ id: Id }), RoutineSchema),
	/** Every usage cap that is set, the account's and each bot's, with its use this day or month. */
	route("usageCaps", "GET", "/api/usage-caps", None, Obj({ caps: Type.Array(CapStateSchema) })),
	/** The runs the account's routines have scheduled from `from` to `to` (up to six weeks), in time order. */
	route(
		"routineCalendar",
		"GET",
		"/api/routine-calendar",
		Obj({ from: Type.Number(), to: Type.Number() }),
		Obj({ runs: Type.Array(Obj({ routineId: Id, botId: Id, at: Type.Number() })) }),
	),
	route("createRoutine", "POST", "/api/routines", Obj({ botId: Id, ...RoutineFields }), RoutineSchema),
	route(
		"updateRoutine",
		"PATCH",
		"/api/routines/:id",
		/** ifUpdatedAt: the updatedAt of the copy being saved; 409 conflict when the routine changed since. */
		Obj({ id: Id, ...Type.Partial(Obj(RoutineFields)).properties, ifUpdatedAt: Opt(Type.Number()) }),
		RoutineSchema,
	),
	route("deleteRoutine", "DELETE", "/api/routines/:id", Obj({ id: Id }), Ok),
	route("testRoutine", "POST", "/api/routines/:id/test", Obj({ id: Id }), RunSchema),
	/** The account's routines as a calendar feed: whether one is on (its URL is shown only when made). */
	route(
		"routineFeed",
		"GET",
		"/api/routine-feed",
		Obj({}),
		Obj({ on: Type.Boolean(), createdAt: Opt(Type.Number()), lastReadAt: Opt(Type.Number()) }),
	),
	/** A new feed URL, the only response that carries it; an earlier URL stops working. */
	route("mintRoutineFeed", "POST", "/api/routine-feed", Obj({}), Obj({ url: Type.String(), createdAt: Type.Number() })),
	route("stopRoutineFeed", "DELETE", "/api/routine-feed", Obj({}), Ok),
	/** The only response that carries the webhook's secret URL; `updatedAt` is the routine's after the change. */
	route(
		"mintWebhook",
		"POST",
		"/api/routines/:id/webhook",
		Obj({ id: Id }),
		Obj({ trigger: TriggerSchema, url: Type.String(), updatedAt: Opt(Type.Number()) }),
	),
	/**
	 * A made-up event through the saved routine's webhook, as a sender's would come (no sender signs it): it runs the
	 * routine when the routine's type and filters take it. `ignored` says why it did not.
	 */
	route(
		"testWebhook",
		"POST",
		"/api/routines/:id/webhook/test",
		Obj({ id: Id }),
		Obj({ fired: Type.Number(), ignored: Opt(Type.String()) }),
	),
	route(
		"estimateWatch",
		"POST",
		"/api/routines/estimate",
		Obj({ trigger: TriggerSchema }),
		Obj({ computerHoursPerMonth: Type.Number() }),
	),
	route(
		"listRuns",
		"GET",
		"/api/runs",
		Obj({
			botId: Opt(Id),
			routineId: Opt(Id),
			status: Opt(RunStatusSchema),
			from: Opt(Type.Number()),
			to: Opt(Type.Number()),
		}),
		Obj({ runs: Type.Array(RunSchema) }),
	),
	route("stopRun", "POST", "/api/runs/:id/stop", Obj({ id: Id }), RunSchema),
	route(
		"listUsage",
		"GET",
		"/api/usage",
		Obj({ from: Opt(Type.Number()), to: Opt(Type.Number()) }),
		Obj({ rows: Type.Array(UsageRowSchema) }),
	),

	// Pages
	route(
		"listPages",
		"GET",
		"/api/pages",
		Obj({ q: Opt(Type.String()) }),
		Obj({ pages: Type.Array(PageSummarySchema) }),
	),
	route("getPage", "GET", "/api/pages/:id", Obj({ id: Id }), PageSchema),
	route(
		"updatePage",
		"PATCH",
		"/api/pages/:id",
		Obj({
			id: Id,
			baseVersion: Type.Number(),
			title: Opt(Type.String()),
			pinned: Opt(Type.Boolean()),
			blocks: Opt(Type.Array(PageBlockSchema)),
		}),
		PageSchema,
	),
	/** Deletes the page for good: its versions and its share link go with it. */
	route("deletePage", "DELETE", "/api/pages/:id", Obj({ id: Id }), Ok),
	/** Pins a page to the top of its bot's Library (and of the pages list), or unpins it; the page's version stays. */
	route("pinPage", "PUT", "/api/pages/:id/pin", Obj({ id: Id, pinned: Type.Boolean() }), Ok),
	route(
		"listPageVersions",
		"GET",
		"/api/pages/:id/versions",
		Obj({ id: Id }),
		Obj({ versions: Type.Array(Obj({ version: Type.Number(), updatedAt: Type.Number(), author: Type.String() })) }),
	),
	route("getPageVersion", "GET", "/api/pages/:id/versions/:version", Obj({ id: Id, version: Id }), PageSchema),
	route(
		"restorePageVersion",
		"POST",
		"/api/pages/:id/versions/:version/restore",
		Obj({ id: Id, version: Id }),
		PageSchema,
	),
	route(
		"pressPageButton",
		"POST",
		"/api/pages/:id/buttons/:blockId",
		// A code page's own controls send their action (and label) with the code block's id.
		Obj({ id: Id, blockId: Id, action: Opt(PageActionSchema), label: Opt(Type.String()) }),
		Obj({ runId: Opt(Id), approval: Opt(ApprovalSchema) }),
	),
	route(
		"getPageShare",
		"GET",
		"/api/pages/:id/share",
		Obj({ id: Id }),
		Obj({ access: Type.Union([Type.Literal("private"), Type.Literal("link")]), url: Opt(Type.String()) }),
	),
	/** "link": anyone with the link can view the page, with no sign-in; "private" turns the link off. */
	route(
		"setPageShare",
		"PUT",
		"/api/pages/:id/share",
		Obj({ id: Id, access: Type.Union([Type.Literal("private"), Type.Literal("link")]) }),
		Obj({ access: Type.Union([Type.Literal("private"), Type.Literal("link")]), url: Opt(Type.String()) }),
	),
	route(
		"exportPage",
		"GET",
		"/api/pages/:id/export",
		Obj({ id: Id, format: Type.Union([Type.Literal("markdown"), Type.Literal("pdf")]) }),
		Obj({ fileId: Id }),
	),

	// Inbox and tasks
	route(
		"listInbox",
		"GET",
		"/api/inbox",
		None,
		Obj({ items: Type.Array(InboxItemSchema), tasks: Type.Array(TaskSchema) }),
	),
	/** Marks every unread inbox item read; how many it marked. */
	route("markInboxRead", "POST", "/api/inbox/read-all", None, Obj({ marked: Type.Number() })),
	route(
		"updateInboxItem",
		"PATCH",
		"/api/inbox/:id",
		Obj({ id: Id, pinned: Opt(Type.Boolean()), done: Opt(Type.Boolean()), read: Opt(Type.Boolean()) }),
		InboxItemSchema,
	),
	route(
		"createTask",
		"POST",
		"/api/tasks",
		Obj({ title: Type.String({ minLength: 1 }), ownerBotId: Opt(Id), due: Opt(Type.Number()) }),
		TaskSchema,
	),
	route(
		"updateTask",
		"PATCH",
		"/api/tasks/:id",
		Obj({ id: Id, title: Opt(Type.String()), status: Opt(TaskSchema.properties.status), due: Opt(Type.Number()) }),
		TaskSchema,
	),

	// Group chats
	route(
		"createGroup",
		"POST",
		"/api/groups",
		Obj({ name: Type.String({ minLength: 1 }), memberIds: GroupSchema.properties.memberIds, leadId: Id }),
		GroupSchema,
	),
	route("getGroup", "GET", "/api/groups/:groupId", Obj({ groupId: Id }), GroupSchema),
	route(
		"updateGroup",
		"PATCH",
		"/api/groups/:groupId",
		Obj({
			groupId: Id,
			name: Opt(Type.String()),
			memberIds: Opt(GroupSchema.properties.memberIds),
			leadId: Opt(Id),
			turnBudget: Opt(Type.Number()),
			autoAnswer: Opt(Type.Boolean()),
			pinned: Opt(Type.Boolean()),
		}),
		GroupSchema,
	),
	route("deleteGroup", "DELETE", "/api/groups/:groupId", Obj({ groupId: Id }), Ok),

	// Settings: approvals, vault, 1Password, payments, finance, routing
	route("getApprovalSettings", "GET", "/api/settings/approvals", None, ApprovalSettingsSchema),
	route(
		"updateApprovalSettings",
		"PATCH",
		"/api/settings/approvals",
		Type.Partial(ApprovalSettingsSchema),
		ApprovalSettingsSchema,
	),
	/** What a new rule on one of the lists would have changed over the bots' actions of the last 30 days. */
	route(
		"replayApprovalRule",
		"POST",
		"/api/settings/approvals/replay",
		Obj({
			list: Type.Union([Type.Literal("allow"), Type.Literal("ask"), Type.Literal("block")]),
			rule: Type.Omit(RuleSchema, ["id"]),
		}),
		Obj({
			checked: Type.Number(),
			total: Type.Number(),
			changed: Type.Array(
				Obj({
					title: Type.String(),
					botId: Id,
					at: Type.Number(),
					before: Type.Union([
						Type.Literal("refused"),
						Type.Literal("asks"),
						Type.Literal("runs"),
						Type.Literal("mode"),
					]),
					after: Type.Union([
						Type.Literal("refused"),
						Type.Literal("asks"),
						Type.Literal("runs"),
						Type.Literal("mode"),
					]),
				}),
			),
		}),
	),
	// Automatic preparation: the account's settings, a bot's prepared work and its sources, and the owner's answers.
	route(
		"getPreparationSettings",
		"GET",
		"/api/settings/preparation",
		None,
		Type.Object({
			settings: PreparationSettingsSchema,
			/** What preparation spent and reserved this month, in US dollars. */
			spentUsd: Type.Number(),
		}),
	),
	route(
		"updatePreparationSettings",
		"PATCH",
		"/api/settings/preparation",
		Type.Partial(PreparationSettingsSchema),
		PreparationSettingsSchema,
	),
	route(
		"listPrepared",
		"GET",
		"/api/bots/:botId/prepared",
		Obj({ botId: Id }),
		Obj({ items: Type.Array(PreparedWorkSchema), coverage: Type.Array(SourceCoverageSchema) }),
	),
	route("getPrepared", "GET", "/api/prepared/:id", Obj({ id: Id }), PreparedWorkSchema),
	route(
		"controlPrepared",
		"POST",
		"/api/prepared/:id",
		Obj({
			id: Id,
			action: Type.Union(["dismiss", "handled", "useful", "not_useful", "snooze"].map((value) => Type.Literal(value))),
			/** For snooze: how long, 15 minutes to a week. */
			minutes: Opt(Type.Integer({ minimum: 15, maximum: 10080 })),
		}),
		PreparedWorkSchema,
	),
	/** Models every bot falls back to, in this order, when its own model does not answer; each may set its own thinking level. */
	route(
		"getBackupModels",
		"GET",
		"/api/settings/backup-models",
		None,
		Obj({ models: Type.Array(ModelRefSchema, { maxItems: 5 }) }),
	),
	route(
		"setBackupModels",
		"PUT",
		"/api/settings/backup-models",
		Obj({ models: Type.Array(ModelRefSchema, { maxItems: 5 }) }),
		Obj({ models: Type.Array(ModelRefSchema, { maxItems: 5 }) }),
	),
	/** The model bots use while they work their computer's screen; none: each bot's own. It must read images. */
	route("getComputerModel", "GET", "/api/settings/computer-model", None, Obj({ model: Opt(ModelRefSchema) })),
	route(
		"setComputerModel",
		"PUT",
		"/api/settings/computer-model",
		Obj({ model: Opt(ModelRefSchema) }),
		Obj({ model: Opt(ModelRefSchema) }),
	),
	/** The account's security log, newest first. */
	route("listSecurityEvents", "GET", "/api/security-events", None, Obj({ events: Type.Array(SecurityEventSchema) })),
	route("getLocalModels", "GET", "/api/settings/local-models", None, LocalModelsSchema),
	/** The model names a server lists, asked through the desktop app. `id`: use that saved server's key. */
	route(
		"findLocalModels",
		"POST",
		"/api/settings/local-models/find",
		Obj({ url: Type.String({ minLength: 1 }), key: Opt(Type.String()), id: Opt(Id) }),
		Obj({ models: Type.Array(Type.String()) }),
	),
	/** Adds a server, or changes the one with `id`. A key left out keeps the saved one. */
	route(
		"saveLocalServer",
		"PUT",
		"/api/settings/local-models",
		Obj({
			id: Opt(Id),
			name: Type.String({ minLength: 1 }),
			url: Type.String({ minLength: 1 }),
			key: Opt(Type.String()),
			models: Type.Array(Type.String({ minLength: 1 }), { maxItems: 50 }),
			/** Which of `models` read images; left out, the server keeps what it had. */
			vision: Opt(Type.Array(Type.String({ minLength: 1 }), { maxItems: 50 })),
			contextWindow: Opt(Type.Number()),
		}),
		LocalModelsSchema,
	),
	route("removeLocalServer", "DELETE", "/api/settings/local-models/:id", Obj({ id: Id }), LocalModelsSchema),
	route("getCodingSettings", "GET", "/api/settings/coding", None, CodingSettingsSchema),
	route(
		"setCodingModel",
		"PUT",
		"/api/settings/coding/model",
		Obj({ model: Type.Union([ModelRefSchema, Type.Null()]) }),
		CodingSettingsSchema,
	),
	route("listVault", "GET", "/api/vault", None, Obj({ items: Type.Array(VaultItemSchema) })),
	route(
		"putVault",
		"POST",
		"/api/vault",
		Obj({
			...Type.Omit(VaultItemSchema, ["id", "createdAt"]).properties,
			/** Write-only. */ value: Type.String({ minLength: 1 }),
		}),
		VaultItemSchema,
	),
	route("deleteVault", "DELETE", "/api/vault/:id", Obj({ id: Id }), Ok),
	route("getOnePassword", "GET", "/api/settings/1password", None, OnePasswordSchema),
	route("connectOnePassword", "POST", "/api/settings/1password", None, Url),
	route("disconnectOnePassword", "DELETE", "/api/settings/1password", None, Ok),
	route("getPayments", "GET", "/api/settings/payments", None, PaymentsSchema),
	route("linkWallet", "POST", "/api/settings/payments/link", None, Url),
	route(
		"setSpendLimits",
		"PUT",
		"/api/settings/payments/limits",
		Obj({ limits: Type.Array(SpendLimitSchema) }),
		PaymentsSchema,
	),
	route("getFinance", "GET", "/api/finance", None, FinanceSchema),
	route("linkBank", "POST", "/api/finance/link", None, Obj({ linkToken: Type.String() })),
	route("completeBankLink", "POST", "/api/finance/link/complete", Obj({ publicToken: Type.String() }), FinanceSchema),
	route("unlinkBank", "DELETE", "/api/finance/accounts/:id", Obj({ id: Id }), Ok),
	route("getHomeRouting", "GET", "/api/settings/home-routing", None, HomeRoutingSchema),
	route("updateHomeRouting", "PATCH", "/api/settings/home-routing", Type.Partial(HomeRoutingSchema), HomeRoutingSchema),
	route("getTailscale", "GET", "/api/settings/tailscale", None, TailscaleSchema),
	route(
		"joinTailscale",
		"POST",
		"/api/settings/tailscale",
		Obj({ authKey: Type.String({ minLength: 1 }), exitNode: Opt(Type.String()) }),
		TailscaleSchema,
	),
	route("leaveTailscale", "DELETE", "/api/settings/tailscale", None, TailscaleSchema),

	// Channels
	route("getChannels", "GET", "/api/channels", None, ChannelsSchema),
	route(
		"createTelegramCode",
		"POST",
		"/api/channels/telegram/code",
		Obj({ botId: Id }),
		Obj({ code: Type.String(), expiresAt: Type.Number() }),
	),
	route("slackInstall", "POST", "/api/channels/slack/install", None, Url),
	route(
		"createSlackChannelCode",
		"POST",
		"/api/channels/slack/code",
		Obj({ botId: Id }),
		Obj({ code: Type.String(), expiresAt: Type.Number() }),
	),
	route("linkSlackDms", "POST", "/api/channels/slack/dms", Obj({ botId: Id }), ChannelLinkSchema),
	/** A code to link a chat in Discord, WhatsApp, Teams, Google Chat or iMessage to a bot. */
	route(
		"createChatAppCode",
		"POST",
		"/api/channels/apps/:app/code",
		Obj({ app: ChatAppIdSchema, botId: Id }),
		Obj({ code: Type.String(), expiresAt: Type.Number() }),
	),
	/** The owner's iMessage server (BlueBubbles on their Mac): checked, kept, and its webhook registered. */
	route(
		"connectIMessage",
		"PUT",
		"/api/channels/imessage",
		Obj({
			url: Type.String({ minLength: 1, maxLength: 500 }),
			password: Type.String({ minLength: 1, maxLength: 500 }),
		}),
		Obj({ webhookUrl: Type.String() }),
	),
	route("disconnectIMessage", "DELETE", "/api/channels/imessage", None, Ok),
	route(
		"updateChannelLink",
		"PATCH",
		"/api/channels/links/:id",
		Obj({ id: Id, botId: Opt(Id), mode: Opt(ChannelLinkSchema.properties.mode), rules: Opt(Type.String()) }),
		ChannelLinkSchema,
	),
	route("deleteChannelLink", "DELETE", "/api/channels/links/:id", Obj({ id: Id }), Ok),

	// Billing
	route("getBilling", "GET", "/api/billing", None, BillingSchema),
	route("subscribe", "POST", "/api/billing/subscribe", None, Url),
	route("cancelSubscription", "POST", "/api/billing/cancel", None, BillingSchema),
	/** Dollars, at least 5. */
	route("topUp", "POST", "/api/billing/top-up", Obj({ amount: Type.Number({ minimum: 5 }) }), Url),
	route(
		"setSpendingLimit",
		"PUT",
		"/api/billing/limit",
		Obj({ limit: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]) }),
		BillingSchema,
	),
	route(
		"setAutoTopUp",
		"PUT",
		"/api/billing/auto-top-up",
		Obj({
			enabled: Type.Boolean(),
			threshold: Opt(Type.Number({ minimum: 0 })),
			amount: Opt(Type.Number({ minimum: 5 })),
		}),
		BillingSchema,
	),
] as const;

export type Route = (typeof ROUTES)[number];
export type RouteName = Route["name"];
export type RouteRequest<N extends RouteName> = Static<Extract<Route, { name: N }>["request"]>;
export type RouteResponse<N extends RouteName> = Static<Extract<Route, { name: N }>["response"]>;

/** One method per route, taking its request and resolving to its response. */
export type ApiClient = {
	[R in Route as R["name"]]: (request: Static<R["request"]>) => Promise<Static<R["response"]>>;
};

/** A non-2xx reply; `code` is the JSON body's `error` field. */
export class ApiError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message?: string) {
		// Screens show `message`: without one from the server it is a sentence, not "500 http_error".
		super(
			message ??
				(status >= 500
					? "The server did not answer. Try again in a moment."
					: `The request was refused (${code.replaceAll("_", " ")}).`),
		);
		this.name = "ApiError";
		this.status = status;
		this.code = code;
	}
}

/** Builds the typed client over any fetch (the browser's, the desktop's ticketed one, or the fake backend's). */
export function createApiClient(fetch: typeof globalThis.fetch, base: string): ApiClient {
	const client: Record<string, (request: Record<string, unknown>) => Promise<unknown>> = {};
	for (const route of ROUTES) client[route.name] = (request) => call(fetch, base, route, request);
	return client as unknown as ApiClient;
}

async function call(
	fetch: typeof globalThis.fetch,
	base: string,
	route: RouteDef,
	request: Record<string, unknown>,
): Promise<unknown> {
	const rest: Record<string, unknown> = { ...request };
	const path = route.path.replace(/:(\w+)/g, (_, name: string) => {
		const value = rest[name];
		delete rest[name];
		return encodeURIComponent(String(value));
	});
	const url = new URL(path, base);
	const hasBody = route.method !== "GET" && route.method !== "DELETE";
	if (!hasBody)
		for (const [key, value] of Object.entries(rest))
			if (value !== undefined) url.searchParams.set(key, typeof value === "string" ? value : JSON.stringify(value));
	const response = await fetch(url.toString(), {
		method: route.method,
		headers: hasBody ? { "content-type": "application/json" } : undefined,
		body: hasBody ? JSON.stringify(rest) : undefined,
	});
	if (!response.ok) {
		const body: unknown = await response.json().catch(() => undefined);
		const error = isRecord(body) ? body : {};
		throw new ApiError(
			response.status,
			typeof error.error === "string" ? error.error : "http_error",
			typeof error.message === "string" ? error.message : undefined,
		);
	}
	// A success whose body breaks off or is not JSON (the server dropped mid-answer) is a failure, not an empty answer:
	// as `undefined` it would sit in a screen's cache as if loaded. An empty body is a route that answers nothing.
	let text: string;
	try {
		text = await response.text();
	} catch {
		throw new ApiError(response.status, "bad_response", "The answer was cut off.");
	}
	if (text === "") return undefined;
	try {
		return JSON.parse(text) as unknown;
	} catch {
		throw new ApiError(response.status, "bad_response", "The answer was not readable.");
	}
}

/** Finds the route for a request, with its path params. Query and body values are the caller's to parse. */
export function matchRoute(
	method: string,
	pathname: string,
): { route: Route; params: Record<string, string> } | undefined {
	const parts = pathname.split("/");
	for (const route of ROUTES) {
		if (route.method !== method) continue;
		const params = matchPath(route.path.split("/"), parts);
		if (params) return { route, params };
	}
	return undefined;
}

function matchPath(pattern: string[], parts: string[]): Record<string, string> | undefined {
	if (pattern.length !== parts.length) return undefined;
	const params: Record<string, string> = {};
	for (const [i, segment] of pattern.entries()) {
		const part = parts[i]!;
		if (!segment.startsWith(":")) {
			if (segment !== part) return undefined;
		} else if (part === "") return undefined;
		else params[segment.slice(1)] = decodeURIComponent(part);
	}
	return params;
}

/**
 * Reads a GET or DELETE query into the route's request shape. A value the field's schema accepts as a string
 * stays a string (so an id of "12" stays "12"); otherwise it is the JSON the client encoded. Validation of the
 * whole request is the caller's, with `parse`.
 */
export function queryToRequest(route: Route, search: URLSearchParams): Record<string, unknown> {
	const properties: Record<string, TSchema | undefined> = route.request.properties;
	const request: Record<string, unknown> = {};
	for (const [key, value] of search) {
		const schema = properties[key];
		request[key] = schema && Value.Check(schema, value) ? value : decodeJson(value);
	}
	return request;
}

function decodeJson(value: string): unknown {
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
