// The user object (spec sections 4, 8, 16 and 21): one per account, named by the account id. It holds the vault, the
// model provider credentials, the balance and the file index, all sealed with the account's own data key (itself
// wrapped by the key-encryption key), so destroying that key makes the account's data unreadable at once.
import { refreshPage } from "../pages/widgets.ts";
import { devVaultOrigins } from "../vault/tools.ts";
import type { Credential, CredentialInfo, CredentialStore } from "@knightcode/ai";
import { builtinModels, builtinProviders } from "@knightcode/ai/providers/all";
import { refreshStoredOAuthCredential } from "@knightcode/ai/auth/resolve";
import { defaultModelPerProvider } from "@knightcode/ai/default-models";
import type { CodingSettings, SecurityEvent, FileKind, FileRef, ServerAuth, Skill, SkillFileUpload, SkillScope, VaultItem, LocalModels, LocalModelServer } from "@knightcode/bots-protocol";
import { DurableObject } from "cloudflare:workers";
import { type ArchiveManifest, openArchive, sealArchive } from "../crypto/archive.ts";
import { createDataKey, unwrapDataKey } from "../crypto/envelope.ts";
import { type Env, getKek } from "../env.ts";
import * as balance from "./balance.ts";
import type { Balance, MeteredKind, Reservation } from "./balance.ts";
import { createCredentialsTable, SealedCredentialStore } from "./credentials.ts";
import { beginEnrollment, createEnrollmentTable, spendEnrollment } from "./enrollment.ts";
import { BANK_FEE_PERIOD_MS, BANK_GRACE_MS, type BankAccount, linkBank, PlaidClient } from "../finance/plaid.ts";
import { isDeleted } from "../account/deletion.ts";
import { withDevModels } from "../dev/model.ts";
import { modelsFor } from "../bot/models.ts";
import { fetchPluginPart, fetchPluginSkillFiles, pluginParts } from "../connectors/plugin-indexer.ts";
import { localProviderId, withLocalModels } from "../bot/local-models.ts";
import { HttpResponseReader, requestBytes } from "../desktop/http-tunnel.ts";
import type {
	Account,
	ApprovalSettings,
	Billing,
	CatalogEntry,
	ChannelLink as ProtocolChannelLink,
	Channels,
	FakeSeed,
	Finance,
	HomeRouting,
	InboxItem,
	ModelOption,
	Note,
	Onboarding,
	Page,
	Payments,
	ProviderConnection,
	SignInState,
	Section,
	ServerEvent,
	SpendLimit,
	Tailscale,
	Task,
	UsageRow,
} from "@knightcode/bots-protocol";
import { appOrigin } from "../auth/oauth.ts";
import { appKey, appSkills, type CatalogSource, CURATED, curatedEntries, featuredFirst, mergeCatalog, sourceOf } from "../connectors/catalog.ts";
import { McpServers, type ServerTool } from "../connectors/mcp-servers.ts";
import { appUrl, installationDetails } from "../coding/github.ts";
import { DEFAULT_PERMISSIONS, permissionFor } from "../connectors/permissions.ts";
import { ComposioClient } from "../connectors/composio.ts";
import { capped, panelKey, panelResource } from "../connectors/mcp-apps.ts";
import { issueLinkCode } from "../channels/linking.ts";
import { paymentsAvailable, paymentsProviderFor } from "../payments/link.ts";
import { providerFields } from "./provider-fields.ts";
import { hasWebSignIn, SignIns } from "./sign-in.ts";
import { financeAvailable } from "../finance/plaid.ts";
import { AWAY_MS } from "../inbox/catch-up.ts";

const ONBOARDING = ["providers", "bot", "app", "approvals", "chat-app"] as const;
import { AccountState, type BotFlags, type GroupFlags } from "./account-state.ts";
import { createAuditTable, listSecurityEvents, recordSecurityEvent } from "./audit.ts";
import { createDocsTable, readDoc, updateDoc, writeDoc } from "./docs.ts";
import { ThreadHub } from "./hub.ts";
import { DesktopLink, type ExecResult, type Tunnel } from "../desktop/link.ts";
import { type Feature, planAllows, type PlanStatus } from "../billing/plans.ts";
import { createUsageTable, recordUsage, type UsageDelta, usageSummary } from "../billing/usage.ts";
import type { BillingChange } from "../billing/webhooks.ts";
import { Inbox } from "../inbox/inbox.ts";
import {
	addSubscription,
	createPushTables,
	hold,
	isActive,
	markPresence,
	type Notice,
	previewsAllowed,
	pushFor,
	removeSubscription,
	setPreviewsAllowed,
	subscriptions,
	takeHeld,
} from "../push/presence.ts";
import { type PushSubscription, sendPush } from "../push/web-push.ts";
import type { Purchase } from "../payments/link.ts";
import { checkLimits, createSpendTables, recordPurchase, setLimit } from "../payments/spend-approvals.ts";
import { type Editor, PageStore } from "../pages/pages.ts";
import { deleteSkillFile, readSkillFile } from "../skills/files.ts";
import { asUpload } from "../skills/github-import.ts";
import { addSkill, createSkillsTable, deleteSkill, getSkill, listSkills, putSkillFiles, replaceSkillFiles, shareSkill, type SkillInput, updateSkill } from "../skills/library.ts";
import { byteStream, createFilesTable, type FileMeta, getFile, listFiles, pinFile, putFile } from "./files.ts";
import { createOutboxTable, flushJournal, type JournalEntry, recordJournal } from "./journal.ts";
import { createVaultTable, type RevealPurpose, type VaultInput, vaultDelete, vaultList, vaultPut, vaultReveal } from "./vault.ts";
import { PLAN } from "../billing/plans.ts";
import { unitCost } from "./balance.ts";

/** Where a computer's saved workspace lives: the shared computer's under the account, a bot's own under that bot. */
const PLUGIN_TEXT_MAX = 40_000;
/** Skill files one plugin connect reads from its marketplace (each read is a subrequest). */
const PLUGIN_SKILL_FILES_MAX = 200;
const HELPER_PRESETS_MAX = 100;

/** A role a bot can give a helper (from a plugin's agent file). */
export interface HelperPreset {
	name: string;
	description: string;
	instructions: string;
	/** The plugin it came with. */
	appId: string;
}

/** The thinking levels a model that reasons is offered at, in every picker. */
const THINKING_CHOICES: readonly string[] = ["low", "medium", "high"];
/** A backup model; `thinking` is the level it runs at, or the failed bot's own level when unset. */
export type BackupModel = { provider: string; modelId: string; thinking?: string };
const LOCAL_SERVERS_MAX = 5;
/** What a new server's models are taken to hold until the owner says otherwise. */
const LOCAL_CONTEXT_DEFAULT = 32_768;
const LOCAL_FIRST_ANSWER_MS = 5 * 60_000;
const TUNNEL_FRAME = 256 * 1024;
/** How long before a connection Composio did not revoke is tried again. */
const REVOKE_RETRY_MS = 10 * 60_000;
const LOCAL_OFFLINE = "Your computer is not reachable: open the KnightCode desktop app on the computer that runs this model, signed in to this account.";

const hostPort = (url: URL) => `${url.hostname.toLowerCase()}:${url.port || "80"}`;

/** A local model server's address, tidied: plain http (the desktop app makes a raw connection), no query, no trailing slash. */
function localServerUrl(raw: string): string {
	let url: URL;
	try {
		url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw.trim()) ? raw.trim() : `http://${raw.trim()}`);
	} catch {
		throw new Error("That is not an address. Try http://localhost:11434/v1.");
	}
	if (url.protocol !== "http:") throw new Error("Use an http:// address, such as http://localhost:11434/v1. Servers on your own computer do not use https.");
	if (url.username || url.password) throw new Error("Leave the user name and password out of the address; put a key in the API key box.");
	return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

const workspacePrefix = (accountId: string, generation: number, botId?: string) =>
	`computers/${accountId}/${botId ? `bots/${encodeURIComponent(botId)}/` : ""}${String(generation).padStart(8, "0")}/`;

async function* streamChunks(stream: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
	const reader = stream.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return;
		yield value;
	}
}

/** How soon a journal copy that failed is tried again. */
const JOURNAL_RETRY_MS = 30_000;

/** A coding run is handed a sign-in with at least this long left. */
const CODING_TOKEN_MIN_MS = 10 * 60_000;

/** Vault kinds and approval modes as the security log names them. */
const VAULT_KIND = { api: "API credential", login: "login", env: "variable" } as const;
const MODE_NAME = { ask: "Ask", auto: "Auto-Review", never: "Never ask" } as const;

export class UserObject extends DurableObject<Env> {
	readonly #signIns = new SignIns();
	readonly #sql: SqlStorage;
	#pages: PageStore | undefined;
	#inbox: Inbox | undefined;
	#dataKey: Promise<CryptoKey> | undefined;
	#credentials: SealedCredentialStore | undefined;
	readonly #desktop: DesktopLink;
	readonly #hub: ThreadHub;
	readonly #state: AccountState;
	/** Purged: this instance writes nothing more. */
	#deleted = false;

	/** This instance, as opposed to the object: it changes when the object resets (development tests wait on it). */
	readonly #instance = crypto.randomUUID();
	instanceId(): string {
		return this.#instance;
	}

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.#sql = ctx.storage.sql;
		this.#desktop = new DesktopLink(ctx, env, () => this.#accountId);
		this.#hub = new ThreadHub(ctx, env, () => this.#accountId, (thread) => this.#state.reactions(thread));
		this.#state = new AccountState(this.#sql);
		ctx.blockConcurrencyWhile(async () => {
			this.#sql.exec("CREATE TABLE IF NOT EXISTS data_key (id INTEGER PRIMARY KEY CHECK (id = 1), wrapped TEXT NOT NULL)");
			createVaultTable(this.#sql);
			createAuditTable(this.#sql);
			createCredentialsTable(this.#sql);
			createEnrollmentTable(this.#sql);
			balance.createBalanceTables(this.#sql);
			createOutboxTable(this.#sql);
			createFilesTable(this.#sql);
			createSkillsTable(this.#sql);
			createSpendTables(this.#sql);
			createUsageTable(this.#sql);
			createPushTables(this.#sql);
			createDocsTable(this.#sql);
			this.#sql.exec("CREATE TABLE IF NOT EXISTS bank_links (item_id TEXT PRIMARY KEY, accounts INTEGER NOT NULL, renews_at INTEGER NOT NULL, unpaid_since INTEGER)");
			this.#sql.exec("CREATE TABLE IF NOT EXISTS user_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
			// Entries an earlier instance could not copy are copied soon.
			if (this.#sql.exec("SELECT 1 FROM journal_outbox LIMIT 1").toArray().length > 0)
				await ctx.storage.setAlarm(Date.now() + JOURNAL_RETRY_MS);
		});
	}

	// ─── The desktop link ─────────────────────────────────────────────────────

	/** The desktop app's outbound socket; its first frame must be a ticket for this account. */
	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 426 });
		return new URL(request.url).pathname.endsWith("/link") ? this.#desktop.accept() : this.#hub.accept();
	}
	override async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
		if (this.ctx.getTags(socket).includes("client")) return this.#hub.message(socket, message);
		await this.#desktop.message(socket, message);
	}
	override webSocketClose(socket: WebSocket, code: number): void {
		try {
			socket.close(code, "closed");
		} catch {
			// Already closed.
		}
		if (this.ctx.getTags(socket).includes("client")) return this.#hub.closed();
		this.#desktop.closed();
	}

	/** An account event to every open client (a bot changed, an inbox item, an approval, the computer). */
	broadcast(event: ServerEvent): void {
		this.#hub.broadcast(event);
	}
	desktopOnline(): boolean {
		return this.#desktop.online();
	}
	/** One command on the owner's computer; the desktop asks the owner first when it should. */
	desktopExec(botId: string, session: string, command: string): Promise<ExecResult> {
		return this.#desktop.exec({ botId, session, command });
	}

	/** The account this object belongs to (its name). */
	get #accountId(): string {
		return this.ctx.id.name ?? this.ctx.id.toString();
	}

	/** The account's data key, created on first use and stored wrapped by the key-encryption key. */
	#key(): Promise<CryptoKey> {
		this.#dataKey ??= (async () => {
			const kek = await getKek(this.env);
			const row = this.#sql.exec<{ wrapped: string }>("SELECT wrapped FROM data_key WHERE id = 1").toArray()[0];
			if (row) return unwrapDataKey(kek, row.wrapped);
			const { wrapped } = await createDataKey(kek);
			// Another call may have stored one meanwhile; the first stored key wins.
			this.#sql.exec("INSERT OR IGNORE INTO data_key (id, wrapped) VALUES (1, ?)", wrapped);
			return unwrapDataKey(kek, this.#sql.exec<{ wrapped: string }>("SELECT wrapped FROM data_key WHERE id = 1").one().wrapped);
		})();
		this.#dataKey.catch(() => {
			this.#dataKey = undefined;
		});
		return this.#dataKey;
	}

	// ─── Security log ─────────────────────────────────────────────────────────

	/** Adds a line to the account's security log (from this object, the Worker's sign-in paths and the bots). */
	recordSecurityEvent(event: { kind: SecurityEvent["kind"]; text: string; botId?: string }): void {
		recordSecurityEvent(this.#sql, event);
	}
	securityEvents(limit?: number): SecurityEvent[] {
		return listSecurityEvents(this.#sql, limit);
	}
	#log(kind: SecurityEvent["kind"], text: string): void {
		try {
			recordSecurityEvent(this.#sql, { kind, text });
		} catch (error) {
			// The log never stops the action it describes.
			console.error("security log", error);
		}
	}

	// ─── Vault ────────────────────────────────────────────────────────────────

	async vaultPut(item: VaultInput): Promise<VaultItem> {
		const saved = await vaultPut(this.#sql, await this.#key(), item, devVaultOrigins(this.env));
		this.#log("vault", `Added the ${VAULT_KIND[saved.kind]} ${saved.name}${saved.origin ? ` for ${saved.origin}` : ""}`);
		return saved;
	}

	vaultList(): VaultItem[] {
		return vaultList(this.#sql);
	}

	vaultDelete(id: string): void {
		const item = vaultList(this.#sql).find((candidate) => candidate.id === id);
		vaultDelete(this.#sql, id);
		if (item) this.#log("vault", `Removed the ${VAULT_KIND[item.kind]} ${item.name}`);
	}

	/** For server-side tool code only: no client route reaches this. */
	async vaultReveal(id: string, purpose: RevealPurpose): Promise<string> {
		const value = await vaultReveal(this.#sql, await this.#key(), id, purpose);
		const item = vaultList(this.#sql).find((candidate) => candidate.id === id);
		this.#log("vault", `A bot ${purpose === "fill" ? "filled in" : "used"} the ${item ? VAULT_KIND[item.kind] : "credential"} ${item?.name ?? id}`);
		return value;
	}

	/**
	 * The command variables, exported into the bot's own shell (design section 21): server-side only. Each reveal is
	 * recorded; the security log is not written per command, or every `ls` would add a line.
	 */
	async vaultEnvironment(): Promise<Record<string, string>> {
		const env: Record<string, string> = {};
		for (const item of vaultList(this.#sql).filter((candidate) => candidate.kind === "env"))
			env[item.name] = await vaultReveal(this.#sql, await this.#key(), item.id, "inject");
		return env;
	}

	// ─── Model provider credentials ───────────────────────────────────────────

	/** The account's provider credentials for @knightcode/ai, with `modify` serialized per provider. */
	credentials(): SealedCredentialStore {
		this.#credentials ??= new SealedCredentialStore(this.#sql, () => this.#key());
		return this.#credentials;
	}

	// The store over RPC, for the account's bot objects (a function argument arrives as a stub).
	credentialRead(provider: string): Promise<Credential | undefined> {
		return this.credentials().read(provider);
	}
	credentialList(): Promise<readonly CredentialInfo[]> {
		return this.credentials().list();
	}
	credentialModify(
		provider: string,
		fn: (current: Credential | undefined) => Promise<Credential | undefined>,
	): Promise<Credential | undefined> {
		return this.credentials().modify(provider, fn);
	}
	/** Removing a provider's key or sign-in is a security event, like adding it (the owner's Disconnect, or a revoked sign-in). */
	async credentialDelete(provider: string): Promise<void> {
		const had = (await this.credentials().list()).some((credential) => credential.providerId === provider);
		await this.credentials().delete(provider);
		if (had) this.#log("provider", `Disconnected ${provider}`);
	}

	/** Whether `provider` has usable auth, refreshing an expired OAuth token (once, however many ask at a time). */
	async resolveAuth(provider: string): Promise<boolean> {
		const models = withDevModels(this.env, builtinModels({ credentials: this.credentials() }));
		return (await models.getAuth(provider)) !== undefined;
	}

	async beginEnrollment(provider: string): Promise<{ token: string; expiresAt: number }> {
		return beginEnrollment(this.#sql, provider);
	}

	/** Stores the credential a fresh desktop sign-in produced, if the token is good, unused and for its provider. */
	async completeEnrollment(token: string, credential: Credential): Promise<void> {
		const provider = await spendEnrollment(this.#sql, token);
		if (!provider) throw new Error("enrollment token is unknown, used or expired");
		await this.credentials().modify(provider, async () => credential);
		await this.fillDefaultModel([provider]);
	}

	// ─── Balance ──────────────────────────────────────────────────────────────

	async reserve(kind: MeteredKind, units: number): Promise<Reservation | "insufficient"> {
		// A lapsed plan stops every metered extra; the trial has no bank links or Composio overage.
		if (!this.planAllows(kind === "bank" ? "bank" : kind === "composio" ? "composio_overage" : "computer")) return "insufficient";
		const result = balance.reserve(this.#sql, kind, units, this.#journal);
		await this.#flush();
		return result;
	}

	async settle(reservationId: string, usedUnits: number): Promise<void> {
		balance.settle(this.#sql, reservationId, usedUnits, this.#journal);
		await this.#flush();
	}

	balance(): Balance {
		return balance.balance(this.#sql);
	}

	/** Adds credit once per `key` (a payment's id). */
	async grantCredits(cents: number, key: string): Promise<void> {
		balance.grantCredits(this.#sql, cents, key, this.#journal);
		await this.#flush();
	}

	async setSpendingLimit(cents: number | null): Promise<void> {
		balance.setSpendingLimit(this.#sql, cents, this.#journal);
		await this.#flush();
	}

	readonly #journal = (entry: JournalEntry) => recordJournal(this.#sql, entry);

	/**
	 * Copies the journal outbox to D1. A failure never fails the change it records (that is already stored, and the
	 * caller holds its result); the outbox keeps the entries and this object's alarm copies them later.
	 */
	async #flush(): Promise<void> {
		try {
			await flushJournal(this.#sql, this.env.DB, this.#accountId);
		} catch (error) {
			console.error("journal copy", error);
			await this.ctx.storage.setAlarm(Date.now() + JOURNAL_RETRY_MS);
		}
	}

	override async alarm(): Promise<void> {
		if (this.#deleted) return;
		// A deleted account's object, woken by an alarm a lost instance left: it removes itself instead.
		if (await isDeleted(this.env.DB, this.#accountId)) return this.purge();
		await this.#flush();
		await this.flushPushes();
		await this.renewBankLinks().catch((error: unknown) => console.error("bank renewal", error));
		// A disconnect Composio did not answer: its connections are revoked now, or tried again later.
		if (readDoc(this.#sql, "revoke-pending", () => false)) {
			if (await this.#revokeLeftovers().catch(() => false)) writeDoc(this.#sql, "revoke-pending", false);
			else await this.#alarmAt(Date.now() + REVOKE_RETRY_MS);
		}
		// App events Composio did not register or remove: tried again (a failure arms the next try itself).
		if (readDoc(this.#sql, "app-triggers-pending", () => false)) await this.syncAppTriggers();
	}

	// ─── The client's account ─────────────────────────────────────────────────

	async account(): Promise<Account> {
		const row = await this.env.DB.prepare("SELECT id, name, email, workspace_id, created_at FROM accounts WHERE id = ?")
			.bind(this.#accountId)
			.first<{ id: string; name: string | null; email: string | null; workspace_id: string | null; created_at: number }>();
		const handle = await this.env.DB.prepare("SELECT handle FROM handles WHERE account_id = ?").bind(this.#accountId).first<{ handle: string }>();
		const profile = this.#state.profile();
		const plan = this.plan();
		return {
			id: this.#accountId,
			workspaceId: row?.workspace_id ?? this.#accountId,
			name: profile.name ?? row?.name ?? "",
			...(row?.email ? { email: row.email } : {}),
			...(handle ? { handle: handle.handle } : {}),
			timeZone: profile.timeZone,
			plan: plan === "trialing" ? "trial" : plan,
			...(profile.defaultModel ? { defaultModel: profile.defaultModel } : {}),
			helperModels: profile.helperModels,
			favoriteModels: profile.favoriteModels ?? [],
			createdAt: row?.created_at ?? 0,
		};
	}
	async updateAccount(patch: Partial<Pick<Account, "name" | "timeZone" | "defaultModel" | "helperModels" | "favoriteModels">>): Promise<Account> {
		const { favoriteModels, ...rest } = patch;
		// One entry per model, whatever the client sent.
		const seen = new Set<string>();
		const unique = favoriteModels?.filter(({ provider, modelId }) => {
			const key = JSON.stringify([provider, modelId]);
			return !seen.has(key) && Boolean(seen.add(key));
		});
		this.#state.updateProfile({
			...rest,
			...(unique ? { favoriteModels: unique.map(({ provider, modelId }) => ({ provider, modelId })) } : {}),
		});
		return this.account();
	}

	/** The sidebar flags, with needs-you on every bot that has a card waiting on the owner. */
	sidebar() {
		const sidebar = this.#state.sidebar();
		for (const botId of this.inbox.waiting()) sidebar.bots[botId] = { ...sidebar.bots[botId], needsYou: true };
		return sidebar;
	}
	/** Tells open apps whether these bots now wait on the owner (an inbox card opened or closed). */
	#pushNeedsYou(botIds: Iterable<string>): void {
		const waiting = this.inbox.waiting();
		const flags = this.#state.sidebar().bots;
		for (const botId of new Set(botIds))
			this.broadcast({ kind: "bot-status", botId, needsYou: waiting.has(botId) || (flags[botId]?.needsYou ?? false) });
	}
	setBotFlags(botId: string, flags: BotFlags): void {
		this.#state.setBotFlags(botId, flags);
	}
	setGroupFlags(groupId: string, flags: GroupFlags): void {
		this.#state.setGroupFlags(groupId, flags);
	}
	setSections(sections: Section[]): Section[] {
		return this.#state.setSections(sections);
	}
	reactions(thread: string) {
		return this.#state.reactions(thread);
	}
	react(thread: string, entryId: string, emoji: string) {
		const result = this.#state.react(thread, entryId, emoji);
		// A group's open chats show the reaction at once (a bot's chat gets it from its own object).
		if (thread.startsWith("group:")) this.ctx.waitUntil(this.#hub.groupChanged(thread.slice("group:".length)));
		return result;
	}
	sharedMemory() {
		return this.#state.sharedMemory();
	}
	addSharedNotes(notes: Note[]): void {
		this.#state.addSharedNotes(notes);
	}

	/** The getting-started checklist: what the user has done since signing up, each step marked when it happens. */
	onboarding(): Onboarding {
		const done = readDoc(this.#sql, "onboarding", () => ({}) as Record<string, boolean>);
		return { items: ONBOARDING.map((id) => ({ id, done: done[id] === true })) };
	}
	markOnboarding(id: (typeof ONBOARDING)[number]): void {
		updateDoc(this.#sql, "onboarding", () => ({}) as Record<string, boolean>, (done) => {
			done[id] = true;
		});
	}

	/** The catch-up for the time the user was away (none when they were not away long). */
	async catchUpNow() {
		const now = Date.now();
		const seen = this.#sql.exec<{ value: string }>("SELECT value FROM user_meta WHERE key = 'last_activity'").toArray()[0]?.value;
		// Since the user was last here (an account never seen: the last four hours, the catch-up's own window).
		const since = seen ? Number(seen) : now - AWAY_MS;
		this.touch(now);
		const items = this.inbox.since(since);
		if (items.length === 0) return null;
		return {
			since,
			summary: `${items.length} update${items.length === 1 ? "" : "s"} while you were away.`,
			finished: items.filter((item) => item.kind === "review"),
			waiting: items.filter((item) => item.kind === "approval" || item.kind === "question"),
			failed: items.filter((item) => item.kind === "failure"),
		};
	}

	searchAccount(needle: string) {
		const hits: { kind: "page" | "skill"; id: string; title: string; snippet?: string }[] = [];
		for (const page of this.pages.list(needle)) hits.push({ kind: "page", id: page.id, title: page.title });
		for (const skill of this.skillList({ q: needle })) hits.push({ kind: "skill", id: skill.id, title: skill.name, snippet: skill.description });
		return hits;
	}

	// ─── Providers and models ─────────────────────────────────────────────────

	async providers(): Promise<ProviderConnection[]> {
		const models = withDevModels(this.env, builtinModels({ credentials: this.credentials() }));
		const held = new Set((await this.credentialList()).map((item) => item.providerId));
		return models.getProviders().map((provider) => ({
			provider: provider.id,
			name: provider.name,
			// A provider with both takes its key anywhere; its sign-in runs in the desktop app.
			kind: provider.auth.apiKey ? "api_key" : "oauth",
			status: held.has(provider.id) ? "connected" : "available",
			...(provider.auth.oauth ? { signIn: true } : {}),
			...(hasWebSignIn(provider.id) ? { webSignIn: true } : {}),
			...(providerFields(provider.id) ? { fields: providerFields(provider.id) } : {}),
			...(provider.id === "anthropic"
				? { note: "With a Claude sign-in, bots' usage bills to your extra usage, not your plan's included limits." }
				: {}),
		}));
	}
	/** Starts `provider`'s sign-in here; the login writes the credential to the vault itself. */
	beginSignIn(provider: string): Promise<SignInState> {
		const models = builtinModels({ credentials: this.credentials() });
		return this.#signIns.begin(provider, async (interaction) => {
			await models.login(provider, "oauth", interaction);
			this.#log("provider", `Signed in to ${provider}`);
			this.markOnboarding("providers");
			await this.fillDefaultModel([provider]);
		});
	}
	readSignIn(provider: string): SignInState {
		return this.#signIns.read(provider);
	}
	answerSignIn(provider: string, value: string): SignInState {
		return this.#signIns.answer(provider, value);
	}
	cancelSignIn(provider: string): void {
		this.#signIns.cancel(provider);
	}
	async connectApiKey(provider: string, key: string, env?: Record<string, string>): Promise<ProviderConnection> {
		await this.credentials().modify(
			provider,
			async () => ({ type: "api_key", key, ...(env ? { env } : {}) }) as Credential,
		);
		this.#log("provider", `Connected ${provider} with an API key`);
		this.markOnboarding("providers");
		await this.fillDefaultModel([provider]);
		const found = (await this.providers()).find((candidate) => candidate.provider === provider);
		return found ?? { provider, name: provider, kind: "api_key", status: "connected" };
	}
	async completeEnrollmentFor(provider: string, token: string, credential: Credential): Promise<ProviderConnection | undefined> {
		const enrolled = await spendEnrollment(this.#sql, token);
		if (!enrolled || enrolled !== provider) return undefined;
		await this.credentials().modify(provider, async () => credential);
		this.#log("provider", `Signed in to ${provider} from the desktop app`);
		this.markOnboarding("providers");
		await this.fillDefaultModel([provider]);
		return (await this.providers()).find((candidate) => candidate.provider === provider);
	}
	/**
	 * Without an account default, takes the first of `providers` (default: connected ones, newest first) whose listed
	 * default model it can use. Providers without a listed default never get a guess; the user picks.
	 */
	async fillDefaultModel(providers?: readonly string[]): Promise<Account["defaultModel"]> {
		const current = this.#state.profile().defaultModel;
		if (current) return current;
		const candidates = providers ?? this.credentials().newestFirst();
		// A failed lookup (a sign-in that cannot refresh) leaves the default unset; it never fails the connect.
		const available = await builtinModels({ credentials: this.credentials() })
			.getAvailable()
			.catch(() => []);
		for (const provider of candidates) {
			const modelId = defaultModelPerProvider[provider as keyof typeof defaultModelPerProvider];
			if (!modelId || !available.some((model) => model.provider === provider && model.id === modelId)) continue;
			this.#state.updateProfile({ defaultModel: { provider, modelId } });
			return { provider, modelId };
		}
		return undefined;
	}
	/** The models the account's connected providers offer; the user picks each model. */
	async models(): Promise<ModelOption[]> {
		const registry = withLocalModels(this.env, this.#accountId, this.localModelServers(), withDevModels(this.env, builtinModels({ credentials: this.credentials() })));
		const providerNames = new Map(registry.getProviders().map((provider) => [provider.id, provider.name]));
		const signedIn = new Set((await this.credentialList()).filter((item) => item.type === "oauth").map((item) => item.providerId));
		const models = await registry.getAvailable();
		return models.map((model) => ({
			provider: model.provider,
			...(providerNames.has(model.provider) ? { providerName: providerNames.get(model.provider)! } : {}),
			...(signedIn.has(model.provider) ? { signIn: true } : {}),
			modelId: model.id,
			name: model.name,
			thinking: model.reasoning ? [...THINKING_CHOICES] : [],
			images: model.input.includes("image"),
		}));
	}

	// ─── Sign-ins for coding runs ─────────────────────────────────────────────

	/** How the account is connected to `providerId`: a sign-in ("oauth"), an API key, or not at all. */
	async codingSignIn(providerId: string): Promise<"oauth" | "api_key" | undefined> {
		const stored = await this.credentials().read(providerId);
		if (stored?.type !== "oauth") return stored?.type;
		return builtinProviders().some((provider) => provider.id === providerId && provider.auth.oauth) ? "oauth" : undefined;
	}

	/**
	 * A sign-in for a coding run on the computer: the stored credential with at least ten minutes left, refreshed here
	 * first when it has less, and without its refresh token, which never leaves this object. Refreshing runs under the
	 * store's lock, so any number of runs (and the bots themselves) share one sign-in with one refresh.
	 */
	async codingCredential(providerId: string): Promise<Record<string, unknown>> {
		const oauth = builtinProviders().find((provider) => provider.id === providerId)?.auth.oauth;
		let credential = await this.credentials().read(providerId);
		if (!oauth || credential?.type !== "oauth") throw new Error(`${providerId} is not a provider this account signed in to`);
		const soon = (stored: { expires: number }) => Date.now() + CODING_TOKEN_MIN_MS >= stored.expires;
		if (soon(credential)) {
			credential = await refreshStoredOAuthCredential(this.credentials(), providerId, oauth, soon, AbortSignal.timeout(30_000));
			if (credential?.type !== "oauth") throw new Error(`${providerId} was signed out`);
		}
		const { refresh: _refresh, ...rest } = credential;
		this.#log("coding", `Handed a coding run a short-lived ${providerId} sign-in`);
		return rest;
	}

	/** The model coding runs use, when the owner chose one. */
	codingModel(): { provider: string; modelId: string; thinking?: string } | undefined {
		return readDoc(this.#sql, "coding-model", () => undefined as { provider: string; modelId: string; thinking?: string } | undefined) ?? undefined;
	}

	/** Coding runs' settings: their model, the providers they can use, and the GitHub App's installations here. */
	async codingSettings(): Promise<CodingSettings> {
		const signedIn = (await this.credentials().list())
			.filter((item) => item.type === "oauth" && builtinProviders().some((provider) => provider.id === item.providerId && provider.auth.oauth))
			.map((item) => item.providerId);
		const linked = await this.env.DB.prepare("SELECT 1 AS hit FROM identities WHERE provider = 'github' AND account_id = ?").bind(this.#accountId).first();
		const rows = await this.env.DB.prepare("SELECT installation_id FROM github_installations WHERE account_id = ?").bind(this.#accountId).all<{ installation_id: string }>();
		const installations = (await Promise.all(rows.results.map((row) => installationDetails(this.env, row.installation_id).catch(() => undefined)))).filter(
			(item): item is NonNullable<typeof item> => item !== undefined,
		);
		const page = await appUrl(this.env).catch(() => undefined);
		const model = this.codingModel();
		return {
			...(model ? { model } : {}),
			signedIn,
			...(page ? { installUrl: `${page}/installations/new` } : {}),
			githubLinked: linked !== null,
			installations,
		};
	}

	/** Sets (or clears) the coding model: only a model of a provider this account signed in to. */
	async setCodingModel(model: { provider: string; modelId: string; thinking?: string } | null): Promise<CodingSettings> {
		if (model) {
			if ((await this.codingSignIn(model.provider)) !== "oauth") throw new Error("Pick a model from a provider you signed in to.");
			const known = (await modelsFor({ env: this.env, accountId: this.#accountId, local: this.localModelServers() }).getAvailable()).some((item) => item.provider === model.provider && item.id === model.modelId);
			if (!known) throw new Error("That model is not available to this account.");
			writeDoc(this.#sql, "coding-model", { provider: model.provider, modelId: model.modelId, ...(model.thinking ? { thinking: model.thinking } : {}) });
		} else this.#sql.exec("DELETE FROM docs WHERE key = 'coding-model'");
		return this.codingSettings();
	}

	/** The account's backup models, in order: what a bot tries when its own model does not answer. */
	backupModels(): BackupModel[] {
		return readDoc(this.#sql, "backup-models", () => []);
	}
	/** Only the account's own models, each once, at most five; a thinking level only where the model offers it. */
	async setBackupModels(models: BackupModel[]): Promise<BackupModel[]> {
		// The same models the account's bots can reach.
		const available = new Map((await modelsFor({ env: this.env, accountId: this.#accountId, local: this.localModelServers() }).getAvailable()).map((model) => [`${model.provider}/${model.id}`, model]));
		const seen = new Set<string>();
		const kept = models
			.filter((model) => {
				const key = `${model.provider}/${model.modelId}`;
				if (!available.has(key) || seen.has(key)) return false;
				seen.add(key);
				return true;
			})
			.map(({ provider, modelId, thinking }): BackupModel => {
				const offered = available.get(`${provider}/${modelId}`)?.reasoning && thinking !== undefined && THINKING_CHOICES.includes(thinking);
				return { provider, modelId, ...(offered ? { thinking } : {}) };
			})
			.slice(0, 5);
		return writeDoc(this.#sql, "backup-models", kept);
	}

	// ─── Files and pages ──────────────────────────────────────────────────────

	fileRef(id: string): FileRef | undefined {
		return this.listFiles().find((ref) => ref.id === id);
	}
	/** Where the signed-in user downloads a file: the Worker serves it after checking the session. */
	fileUrl(id: string): string {
		return `/api/files/${encodeURIComponent(id)}/content`;
	}
	pinFile(id: string, pinned: boolean): FileRef | undefined {
		return pinFile(this.#sql, id, pinned);
	}
	/** The owner deletes a page: it, its versions and its share link. */
	async pageDelete(id: string): Promise<boolean> {
		if (!this.pages.get(id)) return false;
		this.pages.delete(id, { kind: "user" });
		await this.env.DB.prepare("DELETE FROM shared_pages WHERE account_id = ? AND page_id = ?").bind(this.#accountId, id).run();
		this.broadcast({ kind: "page", pageId: id, version: 0 });
		return true;
	}
	/** Pins a page without a new version. */
	pagePin(id: string, pinned: boolean): boolean {
		const page = this.pages.get(id);
		if (!page) return false;
		this.pages.pin(id, pinned);
		this.broadcast({ kind: "page", pageId: id, version: page.version });
		return true;
	}
	async deleteFile(id: string): Promise<void> {
		this.#sql.exec("DELETE FROM files WHERE id = ?", id);
		await this.env.FILES.delete(`files/${this.#accountId}/${id}`);
	}
	pageVersions(id: string) {
		return this.pages.versions(id).map((version) => ({ version: version.version, updatedAt: version.at, author: version.author }));
	}
	pageVersion(id: string, version: number): Page | undefined {
		return this.pages.version(id, version);
	}
	pageRestore(id: string, version: number): Page {
		const old = this.pageVersion(id, version);
		if (!old) throw new Error(`no version ${version} of ${id}`);
		return this.pages.update(id, { kind: "user" }, { title: old.title, blocks: old.blocks });
	}
	async pageExport(id: string, _format: "markdown" | "pdf"): Promise<string> {
		const page = this.pages.get(id);
		if (!page) throw new Error(`no page ${id}`);
		// ponytail: both formats export Markdown; a PDF renderer is owed.
		const file = await this.putFile({ name: `${page.title}.md`, kind: "bot-output", botId: page.ownerBotId, mime: "text/markdown" }, this.pages.markdown(id));
		return file.id;
	}

	// ─── Inbox and tasks ──────────────────────────────────────────────────────

	inboxAll(): { items: InboxItem[]; tasks: Task[] } {
		return { items: this.inbox.list({ includeDone: true }), tasks: this.inbox.tasks() };
	}
	inboxMark(id: string, patch: { pinned?: boolean; done?: boolean; read?: boolean }): InboxItem | undefined {
		this.inbox.mark(id, patch);
		const item = this.inbox.list({ includeDone: true }).find((candidate) => candidate.id === id);
		if (item && patch.done !== undefined) this.#pushNeedsYou([item.botId]);
		return item;
	}
	taskAdd(task: { title: string; ownerBotId?: string; due?: number; source: Task["source"] }): Task {
		return this.inbox.addTask(task);
	}
	taskUpdate(id: string, patch: { title?: string; status?: Task["status"]; due?: number }): Task {
		if (patch.status) this.inbox.setTask(id, patch.status);
		if (patch.title !== undefined) this.#sql.exec("UPDATE tasks SET title = ? WHERE id = ?", patch.title, id);
		if (patch.due !== undefined) this.#sql.exec("UPDATE tasks SET due = ? WHERE id = ?", patch.due, id);
		const task = this.inbox.tasks().find((candidate) => candidate.id === id);
		if (!task) throw new Error(`no task ${id}`);
		return task;
	}

	// ─── Settings ─────────────────────────────────────────────────────────────

	approvalSettings(): ApprovalSettings {
		return this.#state.approvalSettings();
	}
	updateApprovalSettings(patch: Partial<ApprovalSettings>): ApprovalSettings {
		this.markOnboarding("approvals");
		const before = this.#state.approvalSettings();
		// A rule already on a list is not added again (each "Always allow" on the same tool used to add one more).
		const once = (rules: ApprovalSettings["allow"]) => rules.filter((rule, i) => rules.findIndex((other) => other.kind === rule.kind && other.value === rule.value) === i);
		const after = this.#state.updateApprovalSettings({
			...patch,
			...(patch.allow ? { allow: once(patch.allow) } : {}),
			...(patch.block ? { block: once(patch.block) } : {}),
		});
		// What changed, in the owner's words: the mode, and rules added to or removed from each list.
		if (after.mode !== before.mode) this.#log("approvals", `Approval mode changed from ${MODE_NAME[before.mode]} to ${MODE_NAME[after.mode]}`);
		for (const [list, label] of [["allow", "Always allow"], ["block", "Block"]] as const) {
			const had = new Set(before[list].map((rule) => `${rule.kind}:${rule.value}`));
			const has = new Set(after[list].map((rule) => `${rule.kind}:${rule.value}`));
			for (const rule of after[list]) if (!had.has(`${rule.kind}:${rule.value}`)) this.#log("approvals", `Added ${rule.value} to ${label}`);
			for (const rule of before[list]) if (!has.has(`${rule.kind}:${rule.value}`)) this.#log("approvals", `Removed ${rule.value} from ${label}`);
		}
		return after;
	}
	homeRouting(): HomeRouting {
		return this.#state.homeRouting();
	}
	/**
	 * Home routing as the desktop app reads it to decide which private addresses it may connect to: the owner's own
	 * list, and their local model servers. Those are reached only as models (see `homeFetch`).
	 */
	homeRoutingForDesktop(): HomeRouting {
		const routing = this.homeRouting();
		return { ...routing, allowedPrivateHosts: [...new Set([...routing.allowedPrivateHosts, ...this.#localHosts()])] };
	}

	// ─── Local models ─────────────────────────────────────────────────────────
	// OpenAI-compatible servers on the owner's own computer. The cloud cannot reach a home computer, so requests go
	// down the desktop app's link as a raw connection it makes; a server's key is sealed here and added here.

	localModelServers(): LocalModelServer[] {
		return readDoc<LocalModelServer[]>(this.#sql, "local-models", () => []);
	}
	localModels(): LocalModels {
		return { servers: this.localModelServers(), desktopOnline: this.#desktop.online() };
	}
	/**
	 * host:port of each server, as the desktop app's allow-list spells them, and of any address whose models are being
	 * looked up right now: that happens before a server is saved, and the desktop app connects only where this list says.
	 */
	#localHosts(): string[] {
		return [...new Set([...this.localModelServers().map((server) => hostPort(new URL(server.url))), ...this.#probing.keys()])];
	}
	/** Addresses with a model lookup on its way, and how many. In memory only: never a standing allowance. */
	#probing = new Map<string, number>();

	/** Adds a server, or changes the one with `id`. */
	async saveLocalServer(input: { id?: string; name: string; url: string; key?: string; models: string[]; contextWindow?: number }): Promise<LocalModels> {
		const url = localServerUrl(input.url);
		const servers = this.localModelServers();
		const before = input.id ? servers.find((server) => server.id === input.id) : undefined;
		if (input.id && !before) throw new Error("That server is no longer in your list.");
		if (!before && servers.length >= LOCAL_SERVERS_MAX) throw new Error(`You can add up to ${LOCAL_SERVERS_MAX} local model servers.`);
		const name = input.name.trim().slice(0, 60);
		if (!name) throw new Error("Give the server a name.");
		if (servers.some((server) => server.id !== before?.id && server.name.toLowerCase() === name.toLowerCase())) throw new Error("Another server already has that name.");
		const models = [...new Set(input.models.map((model) => model.trim()).filter(Boolean))];
		if (models.some((model) => model.length > 200 || /\s/.test(model))) throw new Error("A model name has no spaces and at most 200 characters.");
		const id = before?.id ?? crypto.randomUUID().slice(0, 8);
		if (input.key) await this.credentials().modify(`local:${id}`, async () => ({ type: "api_key", key: input.key }) as Credential);
		const next: LocalModelServer = {
			id,
			name,
			url,
			models,
			contextWindow: Math.min(2_000_000, Math.max(2_048, Math.round(input.contextWindow ?? before?.contextWindow ?? LOCAL_CONTEXT_DEFAULT))),
			hasKey: Boolean(input.key) || (before?.hasKey ?? false),
		};
		writeDoc(this.#sql, "local-models", before ? servers.map((server) => (server.id === id ? next : server)) : [...servers, next]);
		this.#log("provider", `${before ? "Changed" : "Added"} the local model server ${name} (${hostPort(new URL(url))})`);
		return this.localModels();
	}

	async removeLocalServer(id: string): Promise<LocalModels> {
		const servers = this.localModelServers();
		const gone = servers.find((server) => server.id === id);
		if (!gone) return this.localModels();
		writeDoc(this.#sql, "local-models", servers.filter((server) => server.id !== id));
		await this.credentials().delete(`local:${id}`);
		// A backup model that was on this server goes with it.
		writeDoc(this.#sql, "backup-models", this.backupModels().filter((model) => model.provider !== localProviderId(id)));
		this.#log("provider", `Removed the local model server ${gone.name}`);
		return this.localModels();
	}

	async #localKey(id: string): Promise<string | undefined> {
		const stored = await this.credentials().read(`local:${id}`);
		return stored?.type === "api_key" ? stored.key : undefined;
	}

	/** The model names a server lists (GET <address>/models), asked through the desktop app. */
	async findLocalModels(rawUrl: string, key?: string, id?: string): Promise<string[]> {
		const url = localServerUrl(rawUrl);
		const secret = key || (id ? await this.#localKey(id) : undefined);
		const host = hostPort(new URL(url));
		this.#probing.set(host, (this.#probing.get(host) ?? 0) + 1);
		let response: Response;
		let text: string;
		try {
			response = await this.#tunnelFetch(new URL(`${url}/models`), { method: "GET", headers: { accept: "application/json", ...(secret ? { authorization: `Bearer ${secret}` } : {}) } });
			text = await response.text();
		} finally {
			const left = this.#probing.get(host)! - 1;
			if (left > 0) this.#probing.set(host, left);
			else this.#probing.delete(host);
		}
		if (response.status === 401 || response.status === 403) throw new Error("The server wants an API key, or did not accept this one.");
		if (!response.ok) throw new Error(`The server answered ${response.status}. Check the address: it usually ends in /v1.`);
		let listed: unknown;
		try {
			listed = (JSON.parse(text) as { data?: unknown }).data;
		} catch {
			listed = undefined;
		}
		if (!Array.isArray(listed)) throw new Error("That address did not answer like a model server. It usually ends in /v1.");
		return listed.flatMap((entry) => (typeof (entry as { id?: unknown })?.id === "string" ? [(entry as { id: string }).id] : [])).slice(0, 500);
	}

	/**
	 * One model request from a bot, sent to the server through the desktop app. A request that cannot be sent is
	 * answered here as a failed request saying why, so the bot's run reports that reason instead of a bare
	 * connection error (and does not keep retrying a computer that is off).
	 */
	async localModelFetch(serverId: string, request: { url: string; method: string; headers: Record<string, string>; body?: string }): Promise<Response> {
		const refuse = (message: string) => Response.json({ error: { message, type: "local_model_unreachable" } }, { status: 424 });
		const server = this.localModelServers().find((candidate) => candidate.id === serverId);
		if (!server) return refuse("That local model server was removed in Settings.");
		const url = new URL(request.url);
		const base = new URL(server.url);
		if (url.protocol !== "http:" || url.host !== base.host || !url.pathname.startsWith(base.pathname)) return refuse(`${server.name}: not this server's address.`);
		const key = server.hasKey ? await this.#localKey(serverId) : undefined;
		const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => name.toLowerCase() !== "authorization"));
		try {
			return await this.#tunnelFetch(url, { method: request.method, headers: { ...headers, ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: request.body });
		} catch (error) {
			return refuse(`${server.name}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/** One HTTP request over a connection the desktop app makes; the answer's body streams as it arrives. */
	async #tunnelFetch(url: URL, init: { method: string; headers: Record<string, string>; body?: string }): Promise<Response> {
		let controller!: ReadableByteStreamController;
		let tunnel: Tunnel | undefined;
		let answer!: (response: Response) => void;
		let fail!: (error: Error) => void;
		const answered = new Promise<Response>((resolve, reject) => ((answer = resolve), (fail = reject)));
		let started = false;
		// A byte stream: RPC carries only those reliably.
		const body = new ReadableStream({ type: "bytes", start: (control) => void (controller = control), cancel: () => tunnel?.close() });
		const reader = new HttpResponseReader({
			head: (status, headers) => {
				started = true;
				for (const name of ["content-length", "transfer-encoding", "connection", "keep-alive"]) headers.delete(name);
				answer(new Response([204, 205, 304].includes(status) ? null : body, { status, headers }));
			},
			body: (bytes) => controller.enqueue(bytes),
			end: () => {
				controller.close();
				tunnel?.close();
			},
			error: (reason) => {
				if (started) controller.error(new Error(reason));
				else fail(new Error(reason));
				tunnel?.close();
			},
		});
		tunnel = await this.#desktop.tunnel(url.hostname, Number(url.port || 80), {
			data: (bytes) => reader.feed(bytes),
			closed: (reason) => reader.closed(reason?.startsWith("refused") ? "the desktop app would not connect to that address" : reason),
		});
		if (!tunnel) throw new Error(LOCAL_OFFLINE);
		const bytes = requestBytes(url, init);
		// ponytail: no backpressure either way; a request is one prompt and an answer is text, both small next to memory.
		for (let at = 0; at < bytes.length; at += TUNNEL_FRAME) tunnel.write(bytes.subarray(at, at + TUNNEL_FRAME));
		// A model loading into memory can take minutes before its first word.
		const timer = setTimeout(() => reader.closed("no answer in 5 minutes"), LOCAL_FIRST_ANSWER_MS);
		try {
			return await answered;
		} finally {
			clearTimeout(timer);
		}
	}
	/**
	 * A page loaded through the owner's own connection when home routing goes through the desktop app (spec section 7):
	 * an HTTP/1.1 GET over a connection the desktop makes. Undefined means "go direct" (routing off, or the link is down
	 * and the owner chose to fall back to the cloud); with fail-closed and no link, the traffic stops.
	 */
	async homeFetch(url: string): Promise<{ ok: true; status: number; body: string } | { ok: false; error: string } | undefined> {
		const routing = this.homeRouting();
		if (!routing.enabled || routing.route !== "desktop") return undefined;
		const target = new URL(url);
		// The desktop app connects to a local model server for model requests only, never as a page for a bot.
		if (this.#localHosts().includes(hostPort(target))) return { ok: false, error: "That address is your local model server. Bots reach it only as a model." };
		// ponytail: plain HTTP only here; HTTPS through the route needs the container's CONNECT proxy (TLS in Chrome).
		if (target.protocol !== "http:") return { ok: false, error: "Only http:// pages load through the home route here." };
		const chunks: Uint8Array[] = [];
		let finish: (reason?: string) => void = () => {};
		const done = new Promise<string | undefined>((resolve) => (finish = resolve));
		const tunnel = await this.#desktop.tunnel(target.hostname, Number(target.port || 80), { data: (bytes) => void chunks.push(bytes), closed: (reason) => finish(reason) });
		if (!tunnel) return routing.failClosed ? { ok: false, error: "Home routing is on and the desktop app is offline, so traffic is stopped." } : undefined;
		const head = [`GET ${target.pathname}${target.search} HTTP/1.1`, `Host: ${target.host}`, "User-Agent: KnightCode Bots", "Connection: close", "", ""];
		tunnel.write(new TextEncoder().encode(head.join("\r\n")));
		const timer = setTimeout(() => finish("timeout"), 30_000);
		const reason = await done;
		clearTimeout(timer);
		tunnel.close();
		if (reason && reason !== "end") return { ok: false, error: `The home route could not reach ${target.host} (${reason}).` };
		const text = new TextDecoder().decode(Uint8Array.from(chunks.flatMap((chunk) => [...chunk])));
		const split = text.indexOf("\r\n\r\n");
		const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(text)?.[1] ?? 0);
		if (split < 0 || !status) return { ok: false, error: `${target.host} sent no HTTP answer.` };
		return { ok: true, status, body: text.slice(split + 4) };
	}
	updateHomeRouting(patch: Partial<HomeRouting>): HomeRouting {
		// A local model server's address is not the owner's to add here: it is reached only as a model, and would
		// otherwise stay allowed for pages after the server is removed.
		const reserved = new Set(this.#localHosts());
		const allowed = patch.allowedPrivateHosts?.filter((host) => !reserved.has(host.toLowerCase()));
		return this.#state.updateHomeRouting({ ...patch, ...(allowed ? { allowedPrivateHosts: allowed } : {}) });
	}
	tailscale(): Tailscale {
		return this.#state.tailscale();
	}
	async joinTailscale(authKey: string, exitNode?: string): Promise<Tailscale> {
		await this.credentials().modify("tailscale", async () => ({ type: "api_key", key: authKey }) as Credential);
		return this.#state.setTailscale({ joined: true, hasKey: true, ...(exitNode ? { exitNode } : {}) });
	}
	async leaveTailscale(): Promise<Tailscale> {
		await this.credentials().delete("tailscale");
		return this.#state.setTailscale({ joined: false, hasKey: false });
	}

	payments(): Payments {
		const limits = this.#sql
			.exec<{ bot_id: string; per_purchase: number; per_month: number }>("SELECT * FROM spend_limits")
			.toArray()
			.map((row) => ({ botId: row.bot_id, perPurchase: row.per_purchase / 100, perMonth: row.per_month / 100 }));
		return { available: paymentsAvailable(this.env, this.country()), linked: readDoc(this.#sql, "wallet", () => null) !== null, limits };
	}
	async linkWallet(returnUrl: string): Promise<{ url: string }> {
		const provider = paymentsProviderFor(this.env);
		if (!provider) throw new Error("payments are not set up");
		const wallet = await provider.linkWallet({ accountId: this.#accountId, returnUrl });
		writeDoc(this.#sql, "wallet", { customerId: wallet.customerId });
		return { url: wallet.url };
	}
	/** The wallet the owner linked, which bots' purchases draw on. */
	walletCustomer(): string | undefined {
		return readDoc(this.#sql, "wallet", () => null as { customerId: string } | null)?.customerId;
	}
	setSpendLimits(limits: SpendLimit[]): Payments {
		this.#sql.exec("DELETE FROM spend_limits");
		for (const limit of limits) setLimit(this.#sql, limit.botId, { perPurchase: limit.perPurchase * 100, perMonth: limit.perMonth * 100 });
		return this.payments();
	}

	async finance(): Promise<Finance> {
		const types: Record<string, Finance["accounts"][number]["type"]> = { depository: "bank", credit: "card", loan: "loan", investment: "brokerage", brokerage: "brokerage" };
		const accounts = financeAvailable(this.country()) ? await this.bankAccounts().catch(() => []) : [];
		return {
			available: financeAvailable(this.country()),
			accounts: accounts.map((account) => ({ id: account.id, name: account.name, type: types[account.type] ?? "bank", mask: account.mask, balance: account.balance, currency: account.currency })),
		};
	}
	async bankLinkToken(): Promise<string> {
		if (!this.planAllows("bank")) throw new Error("bank links are not available on this plan");
		return this.#plaid().linkToken(this.#accountId, this.country() ?? "US");
	}
	/** Unlinks the bank item holding account `accountId` (Plaid links a bank's accounts together). */
	async unlinkBank(accountId: string): Promise<void> {
		for (const item of (await this.credentials().list()).filter((entry) => entry.providerId.startsWith("plaid:"))) {
			const credential = (await this.credentials().read(item.providerId)) as { key?: string } | undefined;
			if (!credential?.key) continue;
			const accounts = await this.#plaid().accounts(credential.key).catch(() => []);
			if (!accounts.some((account) => account.id === accountId)) continue;
			await this.#plaid().removeItem(credential.key);
			await this.credentials().delete(item.providerId);
			this.#sql.exec("DELETE FROM bank_links WHERE item_id = ?", item.providerId.slice("plaid:".length));
		}
	}

	// ─── Channels ─────────────────────────────────────────────────────────────

	async channels(): Promise<Channels> {
		const links = await this.env.DB.prepare("SELECT channel, external_chat, bot_id, mode, created_at FROM channel_links WHERE account_id = ? ORDER BY created_at")
			.bind(this.#accountId)
			.all<{ channel: "telegram" | "slack" | "email"; external_chat: string; bot_id: string; mode: string; created_at: number }>();
		const slack = await this.env.DB.prepare("SELECT 1 AS hit FROM slack_teams WHERE account_id = ?").bind(this.#accountId).first();
		const addresses = await this.env.DB.prepare(
			"SELECT a.bot_id, a.address, b.name FROM bot_addresses a LEFT JOIN bots b ON b.id = a.bot_id WHERE a.account_id = ?",
		)
			.bind(this.#accountId)
			.all<{ bot_id: string; address: string; name: string | null }>();
		const extras = readDoc(this.#sql, "channel-links", () => ({}) as Record<string, { rules?: string; title?: string }>);
		// A chat by what the owner knows it as: their direct messages, or a group or channel by its name.
		const label = (row: { channel: string; external_chat: string; mode: string }) => {
			if (row.channel === "email") return row.external_chat;
			if (row.mode === "direct") return "Direct messages";
			const title = extras[`${row.channel}:${row.external_chat}`]?.title;
			if (row.channel === "slack") return title ? `#${title}` : `Channel ${row.external_chat.split(":")[1]}`;
			return title ?? `Group ${row.external_chat}`;
		};
		return {
			links: links.results.map((row) => ({
				id: `${row.channel}:${row.external_chat}`,
				channel: row.channel,
				botId: row.bot_id,
				externalId: row.external_chat,
				label: label(row),
				...(row.mode === "mentions" || row.mode === "listen" ? { mode: row.mode } : {}),
				...(extras[`${row.channel}:${row.external_chat}`]?.rules ? { rules: extras[`${row.channel}:${row.external_chat}`]!.rules } : {}),
				createdAt: row.created_at,
			})),
			slackInstalled: slack !== null,
			addresses: addresses.results.map((row) => ({ botId: row.bot_id, address: row.address, ...(row.name ? { name: row.name } : {}) })),
		};
	}
	telegramCode(botId: string) {
		return issueLinkCode(this.env.DB, { channel: "telegram", accountId: this.#accountId, botId });
	}
	/** A code to link a Slack channel: sent mentioning the app in that channel. */
	slackChannelCode(botId: string) {
		return issueLinkCode(this.env.DB, { channel: "slack", accountId: this.#accountId, botId });
	}
	async linkSlackDms(botId: string): Promise<ProtocolChannelLink> {
		const team = await this.env.DB.prepare("SELECT team_id, owner_user_id FROM slack_teams WHERE account_id = ?")
			.bind(this.#accountId)
			.first<{ team_id: string; owner_user_id: string | null }>();
		if (!team) throw new Error("Slack is not installed for this account");
		// The DMs of the Slack user who installed the app (inbound DMs are keyed "<team>:<user>"); nobody else's.
		if (!team.owner_user_id) throw new Error("Reinstall the Slack app to link your direct messages");
		const externalChat = `${team.team_id}:${team.owner_user_id}`;
		const now = Date.now();
		await this.env.DB.prepare("INSERT OR REPLACE INTO channel_links (channel, external_chat, account_id, bot_id, mode, created_at) VALUES ('slack', ?, ?, ?, 'direct', ?)")
			.bind(externalChat, this.#accountId, botId, now)
			.run();
		this.markOnboarding("chat-app");
		return { id: `slack:${externalChat}`, channel: "slack", botId, externalId: externalChat, label: "Slack direct messages", createdAt: now };
	}
	async updateChannelLink(id: string, patch: { botId?: string; mode?: "mentions" | "listen"; rules?: string }): Promise<ProtocolChannelLink | undefined> {
		const [channel, ...rest] = id.split(":");
		const externalChat = rest.join(":");
		if (patch.botId || patch.mode)
			await this.env.DB.prepare("UPDATE channel_links SET bot_id = COALESCE(?, bot_id), mode = COALESCE(?, mode) WHERE channel = ? AND external_chat = ? AND account_id = ?")
				.bind(patch.botId ?? null, patch.mode ?? null, channel, externalChat, this.#accountId)
				.run();
		if (patch.rules !== undefined)
			updateDoc(this.#sql, "channel-links", () => ({}) as Record<string, { rules?: string }>, (extras) => {
				extras[id] = { ...extras[id], rules: patch.rules };
			});
		return (await this.channels()).links.find((link) => link.id === id);
	}
	/** A linked group's name, as its chat app gave it. */
	setChannelTitle(id: string, title: string): void {
		updateDoc(this.#sql, "channel-links", () => ({}) as Record<string, { rules?: string; title?: string }>, (extras) => {
			extras[id] = { ...extras[id], title: title.slice(0, 200) };
		});
	}
	channelRules(id: string): string | undefined {
		return readDoc(this.#sql, "channel-links", () => ({}) as Record<string, { rules?: string }>)[id]?.rules;
	}
	async deleteChannelLink(id: string): Promise<void> {
		const [channel, ...rest] = id.split(":");
		await this.env.DB.prepare("DELETE FROM channel_links WHERE channel = ? AND external_chat = ? AND account_id = ?").bind(channel, rest.join(":"), this.#accountId).run();
	}

	// ─── Billing view ─────────────────────────────────────────────────────────

	billing(): Billing {
		const plan = this.plan();
		const current = this.balance();
		const meta = (key: string) => this.#sql.exec<{ value: string }>("SELECT value FROM user_meta WHERE key = ?", key).toArray()[0]?.value;
		const usedBytes = this.#sql.exec<{ total: number | null }>("SELECT SUM(size) AS total FROM files").one().total ?? 0;
		// This month's computer time (UTC), the period the plan's hours and the spending limit both count in.
		const monthStart = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1);
		const computerCents =
			this.#sql
				.exec<{ total: number | null }>(
					"SELECT SUM(used) AS total FROM reservations WHERE kind = 'computer' AND state = 'settled' AND created_at >= ?",
					monthStart,
				)
				.one().total ?? 0;
		return {
			plan: plan === "trialing" ? "trial" : plan,
			...(meta("trial_ends_at") ? { trialEndsAt: Number(meta("trial_ends_at")) } : {}),
			...(meta("renews_at") && meta("cancel_at_period_end") !== "1" ? { renewsAt: Number(meta("renews_at")) } : {}),
			...(meta("cancel_at_period_end") === "1" && (plan === "trialing" || plan === "active") && (meta("trial_ends_at") ?? meta("renews_at"))
				? { endsAt: Number(meta("trial_ends_at") ?? meta("renews_at")) }
				: {}),
			// Hours come only with a plan: the trial's few, or the paid plan's; without one the computer runs on credits.
			computerHours: {
				used: Math.round((computerCents / unitCost("computer") / 12) * 10) / 10,
				included: plan === "trialing" ? PLAN.trialComputerHours : plan === "active" ? PLAN.includedComputerHours : 0,
			},
			storage: { usedBytes, includedBytes: PLAN.storageGb * 1024 ** 3 },
			credits: current.credits / 100,
			spendingLimit: current.limit === null ? null : current.limit / 100,
			autoTopUp: this.#state.autoTopUp(),
			receipts: this.#state.receipts(),
		};
	}
	cancelAtPeriodEnd(): Billing {
		this.#sql.exec("INSERT OR REPLACE INTO user_meta (key, value) VALUES ('cancel_at_period_end', '1')");
		return this.billing();
	}
	async setSpendingLimitDollars(limit: number | null): Promise<Billing> {
		await this.setSpendingLimit(limit === null ? null : Math.round(limit * 100));
		await this.env.COMPUTER.get(this.env.COMPUTER.idFromName(this.#accountId)).budgetChanged();
		return this.billing();
	}
	setAutoTopUp(value: { enabled: boolean; threshold?: number; amount?: number }) {
		this.#state.setAutoTopUp(value);
		return this.billing();
	}
	usageRows(from?: number, to?: number): UsageRow[] {
		return this.#sql
			.exec<{ bot_id: string; routine_id: string | null; model: string; runs: number; input: number; output: number; cost: number; day: string }>(
				"SELECT bot_id, routine_id, model, COUNT(*) AS runs, SUM(input) AS input, SUM(output) AS output, SUM(cost) AS cost, strftime('%Y-%m-%d', at / 1000, 'unixepoch') AS day FROM usage WHERE at >= ? AND at <= ? GROUP BY bot_id, routine_id, model, day ORDER BY day DESC",
				from ?? 0,
				to ?? Number.MAX_SAFE_INTEGER,
			)
			.toArray()
			.map((row) => {
				const [provider, ...rest] = row.model.split("/");
				return {
					botId: row.bot_id,
					...(row.routine_id ? { routineId: row.routine_id } : {}),
					model: { provider: provider ?? "", modelId: rest.join("/") },
					runs: row.runs,
					inputTokens: row.input,
					outputTokens: row.output,
					costUsd: row.cost,
					day: row.day,
				};
			});
	}

	// ─── Connectors ───────────────────────────────────────────────────────────

	#connections(): Record<
		string,
		{
			status: "connected" | "reconnect";
			connectedAt: number;
			usageNote?: string;
			permissions?: CatalogEntry["permissions"];
		}
	> {
		return readDoc(this.#sql, "connections", () => ({}));
	}

	/** The catalog (curated servers, indexed plugins, the account's own servers) with this account's connections. */
	#composio(): ComposioClient | undefined {
		return this.env.COMPOSIO_API_KEY ? new ComposioClient({ apiKey: this.env.COMPOSIO_API_KEY, ...(this.env.COMPOSIO_BASE_URL ? { baseUrl: this.env.COMPOSIO_BASE_URL } : {}) }) : undefined;
	}
	#composioCache?: { at: number; entries: CatalogEntry[] };
	#composioFetch?: Promise<CatalogEntry[]>;
	/**
	 * Composio's toolkits, refreshed every ten minutes; the catalog works without them when Composio is down. The list is
	 * stored, so a cold start answers from the last copy and refreshes it behind: every bot asks for it while opening,
	 * and waiting on Composio for the whole list made the bot list time out.
	 */
	async #composioEntries(): Promise<CatalogEntry[]> {
		const client = this.#composio();
		if (!client) return [];
		this.#composioCache ??= readDoc<{ at: number; entries: CatalogEntry[] } | undefined>(this.#sql, "composio-catalog", () => undefined);
		if (this.#composioCache && Date.now() - this.#composioCache.at < 10 * 60_000) return this.#composioCache.entries;
		this.#composioFetch ??= client
			.catalog()
			.then(
				(entries) => {
					this.#composioCache = { at: Date.now(), entries };
					try {
						writeDoc(this.#sql, "composio-catalog", this.#composioCache);
					} catch (error) {
						console.error("composio catalog store", error);
					}
					return entries;
				},
				(error: unknown) => {
					console.error("composio catalog", error);
					return this.#composioCache?.entries ?? [];
				},
			)
			.finally(() => {
				this.#composioFetch = undefined;
			});
		if (!this.#composioCache) return this.#composioFetch;
		this.ctx.waitUntil(this.#composioFetch);
		return this.#composioCache.entries;
	}
	async #sources(): Promise<CatalogSource[]> {
		const plugins = await this.env.DB.prepare("SELECT entry FROM plugin_catalog").all<{ entry: string }>().catch(() => ({ results: [] as { entry: string }[] }));
		return [
			{ kind: "curated", entries: curatedEntries() },
			{ kind: "plugins", entries: plugins.results.map((row) => JSON.parse(row.entry) as CatalogEntry) },
			{ kind: "composio", entries: await this.#composioEntries() },
		];
	}
	async catalog(filter: { q?: string; category?: CatalogEntry["category"]; ids?: readonly string[] } = {}): Promise<CatalogEntry[]> {
		const custom = readDoc(this.#sql, "custom-servers", () => [] as CatalogEntry[]);
		// One entry per app: a server added by hand never duplicates an app a source already offers. Apps without skills
		// of their own get the ones KnightCode writes for the most used apps (spec section 9).
		// A bot asking for its few apps gets only those: the whole catalog is over a thousand entries, merged and sent
		// over RPC to every bot opening.
		const only = filter.ids && new Set(filter.ids.map(appKey));
		const sources = (await this.#sources()).map((source) => (only ? { ...source, entries: source.entries.filter((entry) => only.has(appKey(entry.id))) } : source));
		const sourced = mergeCatalog(sources).map((entry) => (entry.skills.length > 0 ? entry : { ...entry, skills: appSkills(entry.id) }));
		const known = new Set(sourced.map((entry) => entry.id));
		const merged = featuredFirst([...sourced, ...custom.filter((entry) => !known.has(entry.id))]);
		let connections = this.#connections();
		const composio = this.#composio();
		if (composio && Object.values(connections).some((connection) => connection.status === "reconnect")) {
			// Only the latest attempt for each app can complete its current sign-in.
			const held = await this.env.DB.prepare(
				"SELECT connected_account_id, app_id FROM composio_accounts WHERE rowid IN (SELECT MAX(rowid) FROM composio_accounts WHERE account_id = ? GROUP BY app_id)",
			)
				.bind(this.#accountId)
				.all<{ connected_account_id: string; app_id: string }>();
			for (const row of held.results) {
				if (connections[row.app_id]?.status !== "reconnect") continue;
				const status = await composio.connectionStatus(row.connected_account_id);
				if (status !== "ACTIVE") continue;
				updateDoc(
					this.#sql,
					"connections",
					() => ({}) as ReturnType<UserObject["connectionsDoc"]>,
					(current) => {
						if (current[row.app_id]) current[row.app_id] = { ...current[row.app_id]!, status: "connected" };
					},
				);
				this.markOnboarding("app");
				// The sign-in completed: events routines already listen for on this app are registered on it.
				this.ctx.waitUntil(this.syncAppTriggers());
				// Earlier attempts for the app, finished or abandoned, are superseded: revoked so their tokens do not linger.
				this.ctx.waitUntil(this.#revokeSuperseded(row.app_id, row.connected_account_id));
			}
			connections = this.#connections();
		}
		const needle = filter.q?.toLowerCase();
		const ownIds = new Set(custom.map((entry) => entry.id));
		// One read for the whole catalog: it has well over a thousand entries.
		const serverOf = this.#servers().reader();
		return merged
			.filter((entry) => (filter.ids === undefined || filter.ids.includes(entry.id)) && (filter.category === undefined || entry.category === filter.category) && (!needle || `${entry.name} ${entry.maker} ${entry.description}`.toLowerCase().includes(needle)))
			.map((entry) => {
				// A server KnightCode reaches itself: its health and tools, and for the user's own, its address.
				const server = serverOf(entry.id);
				const direct = server
					? {
							...(ownIds.has(entry.id) ? { custom: true, url: server.url } : {}),
							...(server.health ? { health: server.health } : {}),
							...(server.tools ? { tools: server.tools.map(({ name, description, read }) => ({ name, description: description.slice(0, 200), read })) } : {}),
						}
					: {};
				const connection = connections[entry.id];
				if (!connection) return { ...entry, ...direct };
				const { connectedAt, usageNote, permissions } = connection;
				// A server that now refuses the sign-in shows as needing one.
				const status = connection.status === "connected" && server?.health?.status === "signin" ? "reconnect" : connection.status;
				return { ...entry, ...direct, connection: { status, connectedAt }, ...(usageNote ? { usageNote } : {}), ...(permissions ? { permissions } : {}) };
			});
	}

	#mcpServers?: McpServers;
	/** The MCP servers this account reaches directly: the shipped ones and its own. */
	#servers(): McpServers {
		this.#mcpServers ??= new McpServers({
			sql: this.#sql,
			credentials: () => this.credentials(),
			redirectUrl: `${appOrigin(this.env)}/api/mcp/callback`,
			// Development and tests reach the local emulator; production reaches public addresses only.
			allowPrivate: this.env.EMULATE_MCP_URL ? [new URL(this.env.EMULATE_MCP_URL).host] : [],
			builtin: (id) => {
				const server = CURATED.find((curated) => curated.id === id);
				return server ? { url: server.url, auth: server.auth === "oauth" ? "oauth" : server.auth === "api_key" ? "token" : "none" } : undefined;
			},
		});
		return this.#mcpServers;
	}
	/**
	 * The events a Composio app can start a routine on, kept for a day per app; none for other sources, which have no
	 * event channel. Only events that need no settings of their own are offered: they are registered as they are.
	 */
	async appEvents(appId: string): Promise<{ id: string; name: string; description: string }[]> {
		const composio = this.#composio();
		if (!composio || sourceOf(await this.#sources(), appId) !== "composio") return [];
		const key = `app-events:${appId}`;
		const cached = readDoc<{ at: number; events: { id: string; name: string; description: string }[] } | undefined>(this.#sql, key, () => undefined);
		if (cached && Date.now() - cached.at < 24 * 60 * 60_000) return cached.events;
		try {
			const events = (await composio.triggerTypes(appId))
				.filter((type) => !type.requiresConfig)
				.map((type) => ({ id: type.slug, name: type.name, description: type.description.replace(/\s+/g, " ").trim().slice(0, 300) }));
			return writeDoc(this.#sql, key, { at: Date.now(), events }).events;
		} catch (error) {
			console.error("composio events", error);
			return cached?.events ?? [];
		}
	}
	/** "Gmail: New Gmail Message" for run history and notices, from what is already known here (no call to Composio). */
	appEventTitle(appId: string, slug?: string): string {
		const app = this.#composioCache?.entries.find((entry) => entry.id === appId)?.name ?? this.#appName(appId);
		if (!slug) return app;
		const events = readDoc<{ events: { id: string; name: string }[] } | undefined>(this.#sql, `app-events:${appId}`, () => undefined)?.events ?? [];
		return `${app}: ${events.find((event) => event.id === slug)?.name ?? slug}`;
	}

	#triggerSync?: Promise<boolean>;
	#triggerSyncAgain = false;
	/**
	 * Makes Composio's active trigger instances for this account match the app-event routing rows; false if anything
	 * failed, and then the alarm tries again. One runs at a time: a change during a run is picked up by one more pass.
	 */
	syncAppTriggers(): Promise<boolean> {
		if (this.#triggerSync) {
			this.#triggerSyncAgain = true;
			return this.#triggerSync;
		}
		this.#triggerSync = (async () => {
			try {
				let ok: boolean;
				do {
					this.#triggerSyncAgain = false;
					ok = await this.#reconcileAppTriggers().catch((error: unknown) => (console.error("app triggers", error), false));
				} while (this.#triggerSyncAgain);
				if (this.#deleted) return ok;
				if (!ok) {
					writeDoc(this.#sql, "app-triggers-pending", true);
					await this.#alarmAt(Date.now() + REVOKE_RETRY_MS);
				} else if (readDoc(this.#sql, "app-triggers-pending", () => false)) writeDoc(this.#sql, "app-triggers-pending", false);
				return ok;
			} finally {
				this.#triggerSync = undefined;
			}
		})();
		return this.#triggerSync;
	}
	async #reconcileAppTriggers(): Promise<boolean> {
		const composio = this.#composio();
		// A deleted account registers nothing: its deletion removes what it had, and routing rows may outlive that briefly.
		if (!composio || this.#deleted || (await isDeleted(this.env.DB, this.#accountId))) return true;
		// Wanted: every event some routine of the account listens for, as "<app>:<SLUG>".
		const prefix = `${this.#accountId}:`;
		const rows = await this.env.DB.prepare("SELECT DISTINCT route_key FROM routine_triggers WHERE kind = 'composio' AND account_id = ?").bind(this.#accountId).all<{ route_key: string }>();
		const wanted = new Set(rows.results.flatMap((row) => (row.route_key.startsWith(prefix) && row.route_key.slice(prefix.length).includes(":") ? [row.route_key.slice(prefix.length)] : [])));
		// Each connected app's latest connected account is the only one that may hold its events.
		const held = await this.env.DB.prepare(
			"SELECT connected_account_id, app_id FROM composio_accounts WHERE rowid IN (SELECT MAX(rowid) FROM composio_accounts WHERE account_id = ? GROUP BY app_id)",
		)
			.bind(this.#accountId)
			.all<{ connected_account_id: string; app_id: string }>();
		const connections = this.#connections();
		const accounts = held.results.filter((row) => connections[row.app_id]?.status === "connected");
		// Nothing wanted and nothing connected through Composio: no instance can exist, so Composio is not asked.
		if (wanted.size === 0 && held.results.length === 0) return true;
		const appOf = new Map(accounts.map((row) => [row.connected_account_id, row.app_id.toLowerCase()]));
		let ok = true;
		const have = new Set<string>();
		for (const instance of await composio.triggerInstances(this.#accountId)) {
			const app = appOf.get(instance.connectedAccountId);
			const key = `${app}:${instance.slug.toUpperCase()}`;
			if (app && wanted.has(key) && !have.has(key)) {
				// One Composio turned off is registered again below, since it is still wanted.
				if (!instance.disabled) have.add(key);
			} else if (!(await composio.deleteTrigger(instance.id).catch(() => false))) ok = false;
		}
		for (const row of accounts)
			for (const key of wanted) {
				const app = row.app_id.toLowerCase();
				if (!key.startsWith(`${app}:`) || have.has(key)) continue;
				await composio.upsertTrigger(key.slice(app.length + 1), { connectedAccountId: row.connected_account_id, userId: this.#accountId }).catch((error: unknown) => {
					console.error("app trigger", key, error);
					ok = false;
				});
			}
		return ok;
	}
	/** Composio says an app's sign-in expired or it turned an event off: the owner is told, since routines stop firing. */
	async appTriggerNotice(notice: { kind: "disabled" | "expired"; appId: string; slug?: string; connectedAccountId: string }): Promise<void> {
		if (this.#deleted) return;
		if (notice.kind === "disabled") {
			this.inboxAdd({
				kind: "review",
				botId: "account",
				title: `${this.appEventTitle(notice.appId, notice.slug)} was turned off`.slice(0, 200),
				detail: "Composio stopped sending this event, so routines that start on it will not run. Save one of those routines again to turn it back on.",
			});
			return;
		}
		// Only the app's current sign-in matters; an older one expiring changes nothing.
		const latest = await this.env.DB.prepare("SELECT connected_account_id AS id FROM composio_accounts WHERE account_id = ? AND app_id = ? ORDER BY rowid DESC LIMIT 1")
			.bind(this.#accountId, notice.appId)
			.first<{ id: string }>();
		if (latest?.id !== notice.connectedAccountId || this.#connections()[notice.appId]?.status !== "connected") return;
		this.#setConnection(notice.appId, "reconnect");
		this.inboxAdd({ kind: "review", botId: "account", title: `Reconnect ${this.appEventTitle(notice.appId)} to keep its events coming`, detail: "Its sign-in expired, so routines that start on its events will not run until you connect it again." });
	}
	async connectApp(appId: string, options: { skills: boolean; apiKey?: string }): Promise<{ entry: CatalogEntry; authorizeUrl?: string }> {
		const entry = (await this.catalog()).find((candidate) => candidate.id === appId);
		if (!entry) throw new Error(`no app ${appId}`);
		const source = sourceOf(await this.#sources(), appId);
		// A server KnightCode reaches itself (a shipped one, or the user's own): signed in and checked here.
		const server = source === "composio" ? undefined : this.#servers().config(appId);
		if (server) return this.#connectServer(appId, server.auth, options);
		// A Composio-backed app: the user signs in on Composio's page, or gives the app's API key when Composio runs no
		// sign-in for it. Either way Composio holds the credential (spec section 9), so the key is not kept here.
		let authorizeUrl: string | undefined;
		const composio = source === "composio" ? this.#composio() : undefined;
		if (options.apiKey && !composio) await this.credentials().modify(`app:${appId}`, async () => ({ type: "api_key", key: options.apiKey! }) as Credential);
		if (composio) {
			if (entry.auth === "api_key" && !options.apiKey) throw new Error(`${entry.name} needs an API key.`);
			const started: { connectionId: string; redirectUrl?: string } =
				entry.auth === "api_key"
					? await composio.connectWithKey(appId, this.#accountId, options.apiKey!)
					: await composio.connect(appId, this.#accountId, `${appOrigin(this.env)}/connectors/${encodeURIComponent(appId)}`);
			await this.env.DB.prepare(
				"INSERT OR REPLACE INTO composio_accounts (connected_account_id, account_id, app_id) VALUES (?, ?, ?)",
			)
				.bind(started.connectionId, this.#accountId, appId)
				.run();
			authorizeUrl = started.redirectUrl;
		}
		updateDoc(
			this.#sql,
			"connections",
			() => ({}) as ReturnType<UserObject["connectionsDoc"]>,
			(connections) => {
				connections[appId] = {
					...connections[appId],
					status: authorizeUrl ? "reconnect" : "connected",
					connectedAt: Date.now(),
				};
			},
		);
		if (!authorizeUrl) this.markOnboarding("app");
		// A plugin brings its own commands, skills and helper presets; other apps get the skills written for them.
		if (!(source === "plugins" && options.skills && (await this.#addPluginParts(appId)))) this.#addAppSkills(entry, options.skills);
		return { entry: (await this.catalog()).find((candidate) => candidate.id === appId)!, ...(authorizeUrl ? { authorizeUrl } : {}) };
	}
	/**
	 * A connected plugin's own files, read from its marketplace: command files and skills become skills the owner runs
	 * with "/", agent files become helper presets. False when the plugin has none.
	 */
	async #addPluginParts(appId: string): Promise<boolean> {
		const plugin = await pluginParts(this.env.DB, appId);
		if (!plugin || plugin.parts.length === 0) return false;
		const mine = this.skillList({ scope: "app" }).filter((skill) => skill.appId === appId);
		const presets = this.helperPresets().filter((preset) => preset.appId !== appId);
		// Each file read is a subrequest: one connect brings at most this many skill files.
		let budget = PLUGIN_SKILL_FILES_MAX;
		for (const part of plugin.parts) {
			const file = await fetchPluginPart(plugin.repo, part).catch(() => undefined);
			if (!file?.content) continue;
			const content = file.content.slice(0, PLUGIN_TEXT_MAX);
			if (part.kind === "agent") presets.push({ name: file.name, description: file.description, instructions: content, appId });
			else {
				const description = file.description || (part.kind === "command" ? `The /${file.name} command` : "");
				const brought = part.files?.length ? await fetchPluginSkillFiles(plugin.repo, part, budget).catch(() => undefined) : undefined;
				budget -= brought?.uploads.length ?? 0;
				const old = mine.find((skill) => skill.name === file.name);
				const skill = old ? this.skillUpdate(old.id, { description, content }) : this.skillAdd({ name: file.name, description, content, scope: "app", appId });
				// Files that do not fit a skill's limits are left behind; the skill's steps still arrive.
				if (brought || old?.files?.length) {
					try {
						this.skillReplaceFiles(skill.id, brought?.uploads ?? []);
					} catch (error) {
						console.warn("plugin skill files", appId, file.name, error instanceof Error ? error.message : error);
					}
				}
			}
		}
		writeDoc(this.#sql, "helper-presets", presets.slice(0, HELPER_PRESETS_MAX));
		return true;
	}
	/** Roles a bot can give a helper: each a name, when to use it, and the instructions the helper follows. */
	helperPresets(): HelperPreset[] {
		return readDoc(this.#sql, "helper-presets", () => [] as HelperPreset[]);
	}
	#addAppSkills(entry: CatalogEntry, wanted: boolean): void {
		if (!wanted) return;
		for (const skill of entry.skills)
			if (!this.skillList({ scope: "app" }).some((existing) => existing.appId === entry.id && existing.name === skill.name))
				this.skillAdd({ name: skill.name, description: skill.description, content: skill.description, scope: "app", appId: entry.id });
	}
	/** An app's name for the security log, without a network call: a shipped server's, the owner's own, else its id. */
	#appName(appId: string): string {
		return CURATED.find((server) => server.id === appId)?.name ?? readDoc(this.#sql, "custom-servers", () => [] as CatalogEntry[]).find((entry) => entry.id === appId)?.name ?? appId;
	}
	#setConnection(appId: string, status: "connected" | "reconnect"): void {
		if (status === "connected" && this.#connections()[appId]?.status !== "connected") this.#log("app", `Connected ${this.#appName(appId)}`);
		updateDoc(this.#sql, "connections", () => ({}) as ReturnType<UserObject["connectionsDoc"]>, (connections) => {
			connections[appId] = { ...connections[appId], status, connectedAt: connections[appId]?.connectedAt ?? Date.now() };
		});
		if (status === "connected") this.markOnboarding("app");
	}
	/**
	 * Connects a server KnightCode reaches itself. OAuth returns the sign-in page (the connection waits as "reconnect"
	 * until the user comes back); a token or no sign-in is checked now, and a server that does not answer is not
	 * connected.
	 */
	async #connectServer(appId: string, auth: ServerAuth["kind"], options: { skills: boolean; apiKey?: string }): Promise<{ entry: CatalogEntry; authorizeUrl?: string }> {
		const servers = this.#servers();
		if (options.apiKey) await servers.setToken(appId, options.apiKey);
		const authorizeUrl = auth === "oauth" ? await servers.startSignIn(appId) : undefined;
		if (authorizeUrl) this.#setConnection(appId, "reconnect");
		else {
			const health = await servers.check(appId);
			if (health.status !== "ok") throw new Error(health.error ?? "The server did not answer.");
			this.#setConnection(appId, "connected");
		}
		const entry = (await this.catalog()).find((candidate) => candidate.id === appId)!;
		this.#addAppSkills(entry, options.skills);
		return { entry, ...(authorizeUrl ? { authorizeUrl } : {}) };
	}
	/** The redirect back from a server's sign-in page: the id of the server now connected. */
	async finishServerSignIn(state: string, code: string, iss?: string): Promise<string> {
		const appId = await this.#servers().finishSignIn(state, code, iss);
		await this.#servers().check(appId);
		this.#setConnection(appId, "connected");
		return appId;
	}
	testServer(url: string, auth: ServerAuth): Promise<{ ok: boolean; tools: string[]; needsSignIn?: boolean; error?: string }> {
		return this.#servers().test(url, auth);
	}
	async checkConnection(appId: string): Promise<CatalogEntry> {
		if (!this.#servers().config(appId)) throw new Error("This app is checked by its provider.");
		await this.#servers().check(appId);
		return (await this.catalog()).find((candidate) => candidate.id === appId)!;
	}
	async removeCustomServer(appId: string): Promise<void> {
		const custom = readDoc(this.#sql, "custom-servers", () => [] as CatalogEntry[]);
		if (!custom.some((entry) => entry.id === appId)) throw new Error("Only your own servers can be removed.");
		this.#log("app", `Removed your server ${this.#appName(appId)}`);
		await this.disconnectApp(appId);
		await this.#servers().remove(appId);
		writeDoc(this.#sql, "custom-servers", custom.filter((entry) => entry.id !== appId));
	}

	/** For the account's bots: the directly reached servers among `appIds` that are connected, with their tools. */
	async mcpTools(appIds: readonly string[]): Promise<{ appId: string; name: string; usageNote?: string; tools: ServerTool[] }[]> {
		const connections = this.#connections();
		const wanted = appIds.filter((id) => connections[id]?.status === "connected" && this.#servers().config(id));
		if (wanted.length === 0) return [];
		const catalog = await this.catalog({ ids: wanted });
		const out = [];
		for (const appId of wanted) {
			let config = this.#servers().config(appId)!;
			// Never listed yet: list now. Listed a while ago: use what is known and refresh behind the bot.
			if (!config.tools) {
				await this.#servers().check(appId);
				config = this.#servers().config(appId)!;
			} else if (Date.now() - (config.health?.checkedAt ?? 0) > 6 * 60 * 60_000) this.ctx.waitUntil(this.#servers().check(appId));
			const entry = catalog.find((candidate) => candidate.id === appId);
			if (!entry || !config.tools) continue;
			out.push({ appId, name: entry.name, ...(connections[appId]?.usageNote ? { usageNote: connections[appId]!.usageNote } : {}), tools: config.tools });
		}
		return out;
	}
	/** What the owner's permissions say about `tool` of a directly reached server; undefined when `appId` is not one. */
	mcpPermission(appId: string, tool: string): "auto" | "approval" | "blocked" | undefined {
		const config = this.#servers().config(appId);
		const connection = this.#connections()[appId];
		if (!config || connection?.status !== "connected") return undefined;
		const known = config.tools?.find((candidate) => candidate.name === tool);
		if (!known) return "blocked";
		return permissionFor(connection.permissions ?? DEFAULT_PERMISSIONS, { name: tool, annotations: { readOnlyHint: known.read } });
	}
	/** False when the server's tool is meant for the model only (MCP Apps `visibility`), so a panel may not call it. */
	mcpPanelMayCall(appId: string, tool: string): boolean {
		const known = this.#servers().config(appId)?.tools?.find((candidate) => candidate.name === tool);
		return known !== undefined && (known.app?.visibility ?? ["model", "app"]).includes("app");
	}
	/**
	 * Calls a server's tool for a bot, rechecking the owner's permissions at the moment of the call. A tool with a panel
	 * also returns the panel: its HTML is stored once per distinct body, and the card carries its name.
	 */
	async mcpCall(
		appId: string,
		tool: string,
		args: Record<string, unknown>,
		approval: "approved" | "automatic",
	): Promise<{ text: string; isError: boolean; panel?: { resource: string; input?: string; result?: string } }> {
		const permission = this.mcpPermission(appId, tool);
		if (permission === undefined) throw new Error(`${appId} needs to be connected first.`);
		if (permission === "blocked") throw new Error(`${tool} is blocked in this app's permissions.`);
		if (permission === "approval" && approval !== "approved") throw new Error("This app tool needs the owner's approval.");
		try {
			const { text, isError, result, panel } = await this.#servers().call(appId, tool, args);
			if (!panel) return { text, isError };
			const resource = await panelResource(panel.html);
			const key = panelKey(this.#accountId, resource);
			if (!(await this.env.FILES.head(key))) await this.env.FILES.put(key, panel.html, { httpMetadata: { contentType: "text/html; charset=utf-8" } });
			const input = capped(args);
			const output = capped(result);
			return { text, isError, panel: { resource, ...(input !== undefined ? { input } : {}), ...(output !== undefined ? { result: output } : {}) } };
		} catch (error) {
			// A refused sign-in shows on the app's page; the next check says so.
			this.ctx.waitUntil(this.#servers().check(appId));
			throw error;
		}
	}
	connectionsDoc() {
		return this.#connections();
	}
	/**
	 * Revokes the Composio connections whose app is no longer connected here (a connecting or connected app keeps
	 * its own). False when Composio refused or did not answer for any of them: those stay listed for the next try.
	 */
	async #revokeLeftovers(): Promise<boolean> {
		const composio = this.#composio();
		if (!composio) return true;
		const connections = this.#connections();
		const held = await this.env.DB.prepare("SELECT connected_account_id AS id, app_id FROM composio_accounts WHERE account_id = ?").bind(this.#accountId).all<{ id: string; app_id: string }>();
		let clean = true;
		for (const { id, app_id } of held.results) {
			if (connections[app_id]) continue;
			if (await composio.deleteConnection(id).catch(() => false)) await this.env.DB.prepare("DELETE FROM composio_accounts WHERE connected_account_id = ?").bind(id).run();
			else clean = false;
		}
		return clean;
	}
	/** Revokes an app's Composio connections other than `keep`; one Composio refuses stays listed. */
	async #revokeSuperseded(appId: string, keep: string): Promise<void> {
		const composio = this.#composio();
		if (!composio) return;
		const older = await this.env.DB.prepare("SELECT connected_account_id AS id FROM composio_accounts WHERE account_id = ? AND app_id = ? AND connected_account_id != ?")
			.bind(this.#accountId, appId, keep)
			.all<{ id: string }>();
		for (const { id } of older.results)
			if (await composio.deleteConnection(id).catch(() => false)) await this.env.DB.prepare("DELETE FROM composio_accounts WHERE connected_account_id = ?").bind(id).run();
	}
	async disconnectApp(appId: string): Promise<void> {
		if (this.#connections()[appId]) this.#log("app", `Disconnected ${this.#appName(appId)}`);
		updateDoc(this.#sql, "connections", () => ({}) as ReturnType<UserObject["connectionsDoc"]>, (connections) => {
			delete connections[appId];
		});
		// Its events are removed from Composio first, while the connection they hang on still exists.
		await this.syncAppTriggers();
		// A Composio connection is revoked there too, so its tokens do not outlive the connection. When Composio does not
		// answer, the app is disconnected here all the same and the revoke is tried again until it goes through.
		if (!(await this.#revokeLeftovers())) {
			writeDoc(this.#sql, "revoke-pending", true);
			await this.#alarmAt(Date.now() + REVOKE_RETRY_MS);
		}
		if (this.#servers().config(appId)) await this.#servers().signOut(appId);
		else await this.credentials().delete(`app:${appId}`);
		// What a plugin brought goes with it: its commands and skills, and its helper presets.
		const plugin = await pluginParts(this.env.DB, appId);
		if (plugin?.parts.length) for (const skill of this.skillList({ scope: "app" })) if (skill.appId === appId) this.skillDelete(skill.id);
		const presets = this.helperPresets();
		if (presets.some((preset) => preset.appId === appId)) writeDoc(this.#sql, "helper-presets", presets.filter((preset) => preset.appId !== appId));
	}
	async updateConnection(appId: string, patch: { usageNote?: string; permissions?: CatalogEntry["permissions"] }): Promise<CatalogEntry> {
		updateDoc(this.#sql, "connections", () => ({}) as ReturnType<UserObject["connectionsDoc"]>, (connections) => {
			const current = connections[appId];
			if (!current) throw new Error(`${appId} is not connected`);
			connections[appId] = { ...current, ...(patch.usageNote !== undefined ? { usageNote: patch.usageNote } : {}), ...(patch.permissions ? { permissions: patch.permissions } : {}) };
		});
		return (await this.catalog()).find((candidate) => candidate.id === appId)!;
	}
	/** Adds the user's own MCP server. A token or open server is checked and connected now; OAuth connects next. */
	async addCustomServer(name: string, rawUrl: string, auth: ServerAuth = { kind: "none" }): Promise<CatalogEntry> {
		const servers = this.#servers();
		const url = servers.checkUrl(rawUrl).href;
		const custom = readDoc(this.#sql, "custom-servers", () => [] as CatalogEntry[]);
		if (custom.length >= 50) throw new Error("You can add up to 50 servers. Remove one first.");
		const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "server";
		const existing = new Set((await this.catalog()).map((entry) => entry.id));
		let id = base;
		for (let n = 2; existing.has(id); n++) id = `${base}-${n}`;
		const entry: CatalogEntry = {
			id,
			name: name.trim().slice(0, 60),
			maker: new URL(url).host,
			category: "developer",
			icon: "",
			description: "Your own MCP server.",
			auth: auth.kind === "oauth" ? "oauth" : auth.kind === "none" ? "none" : "api_key",
			skills: [],
			permissions: DEFAULT_PERMISSIONS,
		};
		await servers.add(id, url, auth);
		this.#log("app", `Added your server ${name.trim().slice(0, 60)} (${new URL(url).host})`);
		if (auth.kind !== "oauth") {
			const health = await servers.check(id);
			if (health.status !== "ok") {
				await servers.remove(id);
				throw new Error(health.error ?? "The server did not answer.");
			}
		}
		updateDoc(this.#sql, "custom-servers", () => [] as CatalogEntry[], (list) => [...list, entry]);
		if (auth.kind !== "oauth") this.#setConnection(id, "connected");
		return (await this.catalog()).find((candidate) => candidate.id === id)!;
	}

	// ─── Development seeding ──────────────────────────────────────────────────

	/** Development only (BOTS_DEV_SEED): the account-level part of a FakeSeed. */
	async importSeed(seed: FakeSeed): Promise<void> {
		if (this.env.BOTS_DEV_SEED !== "1") throw new Error("seeding is off");
		this.#state.importSeed(seed);
		writeDoc(this.#sql, "onboarding", Object.fromEntries(seed.onboarding.items.map((item) => [item.id, item.done])));
		// The world's own "last here": the catch-up shows what happened since.
		if (seed.catchUp) this.#sql.exec("INSERT OR REPLACE INTO user_meta (key, value) VALUES ('last_activity', ?)", String(Math.min(seed.catchUp.since, Date.now() - AWAY_MS)));
		for (const page of seed.pages) {
			this.pages.import(page);
		}
		for (const skill of seed.skills) this.skillAdd({ name: skill.name, description: skill.description, content: skill.content, scope: skill.scope, ...(skill.botId ? { botId: skill.botId } : {}), ...(skill.appId ? { appId: skill.appId } : {}) });
		for (const item of seed.inbox) this.inbox.add({ kind: item.kind, botId: item.botId, title: item.title, ...(item.detail ? { detail: item.detail } : {}), ...(item.entryId ? { entryId: item.entryId } : {}), ...(item.approvalId ? { approvalId: item.approvalId } : {}) });
		for (const task of seed.tasks) this.inbox.addTask({ title: task.title, ...(task.ownerBotId ? { ownerBotId: task.ownerBotId } : {}), ...(task.due ? { due: task.due } : {}), source: task.source });
		writeDoc(this.#sql, "custom-servers", seed.catalog.filter((entry) => !curatedEntries().some((curated) => curated.id === entry.id)));
		writeDoc(
			this.#sql,
			"connections",
			Object.fromEntries(seed.catalog.filter((entry) => entry.connection).map((entry) => [entry.id, { status: "connected", connectedAt: entry.connection!.connectedAt ?? Date.now() }])),
		);
		for (const item of seed.vault) await this.vaultPut({ ...item, value: `seeded-${item.id}` } as VaultInput);
		this.setCountry("US");
		if (seed.billing.credits > 0) await this.grantCredits(Math.round(seed.billing.credits * 100), `seed:${this.#accountId}`);
		this.applyBilling([{ type: "plan", status: seed.billing.plan === "trial" ? "trialing" : seed.billing.plan, at: Date.now() }]);
		for (const limit of seed.payments.limits) setLimit(this.#sql, limit.botId, { perPurchase: limit.perPurchase * 100, perMonth: limit.perMonth * 100 });
	}

	// ─── Export and deletion ──────────────────────────────────────────────────

	/** Pages (with their blocks) and files (with their contents, base64) for the account export. */
	async exportData(): Promise<{ pages: unknown[]; files: { ref: FileRef; base64: string }[]; skills: unknown[] }> {
		this.#log("data", "Exported the account's data");
		const pages = this.pages.list().map((summary) => this.pages.get(summary.id));
		const files = [];
		for (const ref of this.listFiles()) {
			const file = await this.getFile(ref.id);
			if (file) files.push({ ref, base64: btoa(Array.from(file.body, (byte) => String.fromCharCode(byte)).join("")) });
		}
		// The owner's skills (a bot's own go with its recipe), each with its files as the recipe format carries them.
		const skills = this.skillList({ scope: "user" }).map((skill) => ({
			name: skill.name,
			description: skill.description,
			content: skill.content,
			files: (skill.files ?? []).flatMap((file) => {
				const body = readSkillFile(this.#sql, skill.id, file.path);
				return body ? [asUpload(file.path, body)] : [];
			}),
		}));
		return { pages, files, skills };
	}

	/**
	 * Revokes the account's bank links, then deletes everything this object holds (the data key with it) and its alarm.
	 * Returns the Stripe customer for the caller to delete.
	 */
	async purge(): Promise<void> {
		for (const socket of this.ctx.getWebSockets()) socket.close(4410, "account deleted");
		this.#deleted = true;
		await this.ctx.storage.deleteAlarm();
		await this.ctx.storage.deleteAll();
		// This instance's memory goes too: the next request meets a fresh object over the empty storage.
		setTimeout(() => {
			try {
				this.ctx.abort("purged");
			} catch {
				// The reset is under way; its unwinding is not an error.
			}
		}, 0);
	}

	/**
	 * Removes every bank link at Plaid; each one's token is forgotten only once Plaid confirms. A failure throws with the
	 * rest kept, so deletion stops and can run again.
	 */
	async revokeBanks(): Promise<number> {
		let removed = 0;
		for (const item of (await this.credentials().list()).filter((entry) => entry.providerId.startsWith("plaid:"))) {
			const credential = (await this.credentials().read(item.providerId)) as { key?: string } | undefined;
			if (credential?.key) await this.#plaid().removeItem(credential.key);
			await this.credentials().delete(item.providerId);
			this.#sql.exec("DELETE FROM bank_links WHERE item_id = ?", item.providerId.slice("plaid:".length));
			removed++;
		}
		return removed;
	}

	stripeCustomer(): string | undefined {
		return this.#sql.exec<{ value: string }>("SELECT value FROM user_meta WHERE key = 'stripe_customer'").toArray()[0]?.value;
	}

	// ─── Notifications ────────────────────────────────────────────────────────

	subscribePush(subscription: PushSubscription): void {
		addSubscription(this.#sql, subscription);
	}
	unsubscribePush(endpoint: string): void {
		removeSubscription(this.#sql, endpoint);
	}
	setPushPreviews(allowed: boolean): void {
		setPreviewsAllowed(this.#sql, allowed);
	}

	/** Activity in some app (or leaving it). Pushes wait while active and go out once the user is away. */
	async presence(active: boolean, now = Date.now()): Promise<void> {
		const until = markPresence(this.#sql, active, now);
		this.touch(now);
		if (active) await this.#alarmAt(until);
		else await this.flushPushes(now);
	}

	/** A bot finished or needs input: pushed now if the user is away, else held until they are. */
	async notify(notice: Notice, now = Date.now()): Promise<void> {
		const push = pushFor(notice, previewsAllowed(this.#sql));
		if (!push) return;
		hold(this.#sql, push);
		await this.flushPushes(now);
	}

	/** Sends what is held as one push, unless the user is still active (then the alarm comes back when they leave). */
	async flushPushes(now = Date.now()): Promise<void> {
		if (isActive(this.#sql, now)) return this.#alarmAt(Number(this.#sql.exec<{ value: string }>("SELECT value FROM user_meta WHERE key = 'active_until'").one().value));
		const push = takeHeld(this.#sql);
		if (!push || !this.env.VAPID_PUBLIC_KEY || !this.env.VAPID_PRIVATE_KEY) return;
		const keys = { publicKey: this.env.VAPID_PUBLIC_KEY, privateKey: this.env.VAPID_PRIVATE_KEY, subject: this.env.VAPID_SUBJECT ?? "mailto:support@knightcode.dev" };
		for (const subscription of subscriptions(this.#sql)) {
			const result = await sendPush(subscription, push, keys).catch(() => "failed" as const);
			if (result === "gone") removeSubscription(this.#sql, subscription.endpoint);
		}
	}

	/** The desktop's unread badge: inbox items not yet read. */
	badgeCount(): number {
		return this.inbox.list().filter((item) => !item.read).length;
	}

	async #alarmAt(at: number): Promise<void> {
		const current = await this.ctx.storage.getAlarm();
		if (current === null || current > at) await this.ctx.storage.setAlarm(at);
	}

	// ─── Files ────────────────────────────────────────────────────────────────

	/** A large body comes as a byte stream (an RPC value is capped at 32 MiB). */
	async putFile(meta: FileMeta, body: string | Uint8Array | ArrayBuffer | ReadableStream<Uint8Array>): Promise<FileRef> {
		const bytes = body instanceof ReadableStream ? await new Response(body).arrayBuffer() : body;
		return putFile(this.#sql, this.env.FILES, await this.#key(), this.#accountId, meta, bytes);
	}

	async getFile(id: string): Promise<{ ref: FileRef; body: Uint8Array } | undefined> {
		return getFile(this.#sql, this.env.FILES, await this.#key(), this.#accountId, id);
	}

	/** The file for a download, its body as a byte stream so a file of any size crosses RPC. */
	async fileForDownload(id: string): Promise<{ ref: FileRef; body: ReadableStream<Uint8Array> } | undefined> {
		const file = await this.getFile(id);
		return file && { ref: file.ref, body: byteStream(file.body) };
	}

	listFiles(filter: { botId?: string; kind?: FileKind } = {}): FileRef[] {
		return listFiles(this.#sql, filter);
	}

	// ─── Skills ───────────────────────────────────────────────────────────────

	skillAdd(input: SkillInput): Skill {
		// A skill and its files are saved together or not at all.
		return this.ctx.storage.transactionSync(() => addSkill(this.#sql, input));
	}
	/** One of a skill's files, or undefined when it has none at `path`. */
	skillFile(id: string, path: string): Uint8Array | undefined {
		return readSkillFile(this.#sql, id, path);
	}
	skillPutFiles(id: string, files: SkillFileUpload[]): Skill {
		return this.ctx.storage.transactionSync(() => putSkillFiles(this.#sql, id, files));
	}
	/** Replaces every file of the skill (a re-import of its folder). */
	skillReplaceFiles(id: string, files: SkillFileUpload[]): Skill {
		return this.ctx.storage.transactionSync(() => replaceSkillFiles(this.#sql, id, files));
	}
	skillDeleteFile(id: string, path: string): Skill {
		if (!getSkill(this.#sql, id)) throw new Error("no such skill");
		deleteSkillFile(this.#sql, id, path);
		this.#sql.exec("UPDATE skills SET updated_at = ? WHERE id = ?", Date.now(), id);
		return getSkill(this.#sql, id)!;
	}
	skillList(filter: { scope?: SkillScope; botId?: string; q?: string } = {}): Skill[] {
		return listSkills(this.#sql, filter);
	}
	skillUpdate(id: string, patch: Partial<Pick<SkillInput, "name" | "description" | "content">>): Skill {
		return updateSkill(this.#sql, id, patch);
	}
	skillShare(id: string): Skill {
		return shareSkill(this.#sql, id);
	}
	skillDelete(id: string): void {
		deleteSkill(this.#sql, id);
	}

	// ─── Pages and the inbox ──────────────────────────────────────────────────
	// The library and the inbox span all of the user's bots, so they live here.

	get pages(): PageStore {
		this.#pages ??= new PageStore(this.#sql);
		return this.#pages;
	}

	get inbox(): Inbox {
		this.#inbox ??= new Inbox(this.#sql);
		return this.#inbox;
	}

	pageCreate(ownerBotId: string, title: string, blocks: unknown, author: string, icon?: string) {
		return this.pages.create(ownerBotId, title, blocks, author, icon);
	}
	pageUpdate(
		id: string,
		editor: Editor,
		change: { title?: string; icon?: string; blocks?: unknown; baseVersion?: number },
	) {
		return this.pages.update(id, editor, change);
	}
	pageGet(id: string) {
		return this.pages.get(id);
	}
	pageMarkdown(id: string) {
		return this.pages.markdown(id);
	}
	/** A routine ran: pages whose widgets read its output refresh from it, with no model call (spec section 19). */
	async refreshRoutineWidgets(ref: string, output: string): Promise<number> {
		let refreshed = 0;
		for (const summary of this.pages.list()) {
			const page = this.pages.get(summary.id);
			if (!page?.blocks.some((block) => block.type === "widget" && block.source.kind === "routine" && block.source.ref === ref)) continue;
			const blocks = await refreshPage(page.blocks, { routineOutput: async (wanted) => (wanted === ref ? output : undefined), connectorRead: async () => undefined, file: async () => undefined });
			this.pages.update(page.id, { kind: "bot", botId: page.ownerBotId }, { blocks });
			refreshed++;
		}
		return refreshed;
	}
	pageList(query?: string) {
		return this.pages.list(query);
	}

	inboxAdd(item: Parameters<Inbox["add"]>[0]) {
		const added = this.inbox.add(item);
		this.#pushNeedsYou([added.botId]);
		return added;
	}
	inboxList(options?: { includeDone?: boolean }) {
		return this.inbox.list(options);
	}
	inboxResolveApproval(approvalId: string): void {
		this.#pushNeedsYou(this.inbox.resolveApproval(approvalId));
	}
	inboxResolveEntry(entryId: string): void {
		this.#pushNeedsYou(this.inbox.resolveEntry(entryId));
	}

	/** The user was active in some app now (for the catch-up's 4 hours away). */
	touch(now = Date.now()): number {
		const previous = Number(this.#sql.exec<{ value: string }>("SELECT value FROM user_meta WHERE key = 'last_activity'").toArray()[0]?.value ?? now);
		this.#sql.exec("INSERT OR REPLACE INTO user_meta (key, value) VALUES ('last_activity', ?)", String(now));
		return previous;
	}

	// ─── Plan and usage ───────────────────────────────────────────────────────

	plan(): PlanStatus {
		return (this.#sql.exec<{ value: string }>("SELECT value FROM user_meta WHERE key = 'plan'").toArray()[0]?.value as PlanStatus | undefined) ?? "none";
	}
	planAllows(feature: Feature): boolean {
		return planAllows(this.plan(), feature);
	}
	/** One verified Stripe event's changes; grants and refunds are keyed, so replays change nothing. */
	applyBilling(changes: BillingChange[]): void {
		for (const change of changes) {
			if (change.type === "plan") {
				// Stripe redelivers and reorders events: only a change at least as new as the last one applies.
				const last = Number(this.#sql.exec<{ value: string }>("SELECT value FROM user_meta WHERE key = 'plan_at'").toArray()[0]?.value ?? -1);
				if (change.at < last) continue;
				this.#sql.exec("INSERT OR REPLACE INTO user_meta (key, value) VALUES ('plan', ?), ('plan_at', ?)", change.status, String(change.at));
				// A subscription event brings its dates: the trial's end, the next renewal, and whether it ends there instead.
				if (change.dates) {
					const { trialEndsAt, renewsAt, cancelAtPeriodEnd } = change.dates;
					const put = (key: string, value: number | undefined) =>
						value === undefined
							? this.#sql.exec("DELETE FROM user_meta WHERE key = ?", key)
							: this.#sql.exec("INSERT OR REPLACE INTO user_meta (key, value) VALUES (?, ?)", key, String(value));
					put("trial_ends_at", change.status === "trialing" ? trialEndsAt : undefined);
					put("renews_at", renewsAt);
					put("cancel_at_period_end", cancelAtPeriodEnd ? 1 : undefined);
				}
			}
			else if (change.type === "customer") this.#sql.exec("INSERT OR REPLACE INTO user_meta (key, value) VALUES ('stripe_customer', ?)", change.id);
			else if (change.type === "grant") {
				const added = balance.grantCredits(this.#sql, change.cents, change.key, this.#journal);
				// The Receipts list (dollars), once per payment.
				if (added && change.receipt)
					this.#state.addReceipt({ id: change.key, at: Date.now(), amount: change.receipt.amount / 100, fee: change.receipt.fee / 100, credited: change.cents / 100 });
			}
			else if (change.type === "refund") {
				// What was refunded comes off at the rate it was bought; only the part not already taken back.
				const key = `refunded:${change.chargeId}`;
				const applied = Number(this.#sql.exec<{ value: string }>("SELECT value FROM user_meta WHERE key = ?", key).toArray()[0]?.value ?? 0);
				if (change.refundedTotal <= applied) continue;
				const cents = Math.floor(change.refundedTotal / 1.1) - Math.floor(applied / 1.1);
				this.#sql.exec("INSERT OR REPLACE INTO user_meta (key, value) VALUES (?, ?)", key, String(change.refundedTotal));
				if (cents > 0) balance.revokeCredits(this.#sql, cents, `refund:${change.chargeId}:${change.refundedTotal}`, this.#journal);
			}
		}
	}
	recordUsage(deltas: UsageDelta[]): void {
		recordUsage(this.#sql, deltas);
	}
	usage(since?: number) {
		return usageSummary(this.#sql, since);
	}

	// ─── Country, payments and bank data ───────────────────────────────────────

	/** The account's country (ISO alpha-2), which decides whether payments and finance are offered. */
	country(): string | undefined {
		return this.#sql.exec<{ value: string }>("SELECT value FROM user_meta WHERE key = 'country'").toArray()[0]?.value;
	}
	setCountry(country: string): void {
		this.#sql.exec("INSERT OR REPLACE INTO user_meta (key, value) VALUES ('country', ?)", country.toUpperCase().slice(0, 2));
	}

	setSpendLimit(botId: string, limit: { perPurchase: number; perMonth: number }): void {
		setLimit(this.#sql, botId, limit);
	}
	spendCheck(botId: string, amount: number) {
		return checkLimits(this.#sql, botId, amount);
	}
	/** Checks the bot's limits and holds the amount in one step (nothing awaits between): the purchase's record. */
	spendCommit(botId: string, purchase: Purchase, approvalId: string): { ok: true; id: string } | { ok: false; reason: string } {
		const limits = checkLimits(this.#sql, botId, purchase.amount);
		if (!limits.ok) return limits;
		return { ok: true, id: recordPurchase(this.#sql, botId, purchase, approvalId) };
	}
	/** A held purchase whose credential was refused: the amount is free again. */
	purchaseCancel(id: string): void {
		this.#sql.exec("DELETE FROM purchases WHERE id = ?", id);
	}
	purchaseIssued(botId: string, purchase: Purchase): void {
		this.inbox.add({ kind: "review", botId, title: `Bought ${purchase.item} from ${purchase.merchant}`, detail: `${purchase.amount / 100} ${purchase.currency}` });
	}

	#plaid(): PlaidClient {
		if (!this.env.PLAID_CLIENT_ID || !this.env.PLAID_SECRET) throw new Error("bank data is not set up");
		return new PlaidClient({ clientId: this.env.PLAID_CLIENT_ID, secret: this.env.PLAID_SECRET, apiUrl: this.env.PLAID_API_URL });
	}

	/** Links a bank: the month's fee is reserved first, so too little balance refuses it. */
	async linkBank(publicToken: string): Promise<BankAccount[] | "insufficient"> {
		if (!this.planAllows("bank")) return "insufficient";
		const result = await linkBank({
			plaid: this.#plaid(),
			publicToken,
			reserve: async (units) => {
				const reservation = await this.reserve("bank", units);
				return reservation === "insufficient" ? "insufficient" : { id: reservation.id };
			},
			settle: (reservationId, units) => this.settle(reservationId, units),
			store: async (itemId, accessToken, accounts) => {
				await this.credentials().modify(`plaid:${itemId}`, async () => ({ type: "api_key", key: accessToken }));
				this.#sql.exec(
					"INSERT OR REPLACE INTO bank_links (item_id, accounts, renews_at, unpaid_since) VALUES (?, ?, ?, NULL)",
					itemId,
					accounts,
					Date.now() + BANK_FEE_PERIOD_MS,
				);
			},
		});
		if (result !== "insufficient") await this.#alarmAt(this.#nextBankDue());
		return result;
	}

	/** When the next bank link renews, or an unpaid one's grace ends. */
	#nextBankDue(): number {
		const row = this.#sql
			.exec<{ due: number | null }>("SELECT MIN(CASE WHEN unpaid_since IS NULL THEN renews_at ELSE MIN(renews_at, unpaid_since + ?) END) AS due FROM bank_links", BANK_GRACE_MS)
			.one();
		return row.due ?? Number.MAX_SAFE_INTEGER;
	}

	/**
	 * Each bank link due pays its next month (one unit per account). One that cannot is marked unpaid and the owner told;
	 * after seven unpaid days it is removed at Plaid and here, so the fee stops. Relinking restores it.
	 */
	async renewBankLinks(now = Date.now()): Promise<void> {
		const due = this.#sql
			.exec<{ item_id: string; accounts: number; renews_at: number; unpaid_since: number | null }>("SELECT * FROM bank_links WHERE renews_at <= ?", now)
			.toArray();
		for (const link of due) {
			const reservation = await this.reserve("bank", link.accounts);
			if (reservation !== "insufficient") {
				await this.settle(reservation.id, link.accounts);
				this.#sql.exec("UPDATE bank_links SET renews_at = ?, unpaid_since = NULL WHERE item_id = ?", link.renews_at + BANK_FEE_PERIOD_MS, link.item_id);
				continue;
			}
			if (link.unpaid_since === null) {
				this.#sql.exec("UPDATE bank_links SET unpaid_since = ? WHERE item_id = ?", now, link.item_id);
				this.inbox.add({ kind: "review", botId: "account", title: "A bank link's monthly fee could not be paid", detail: "Top up within 7 days or the link is removed." });
				continue;
			}
			if (now - link.unpaid_since < BANK_GRACE_MS) continue;
			const credential = (await this.credentials().read(`plaid:${link.item_id}`)) as { key?: string } | undefined;
			if (credential?.key) await this.#plaid().removeItem(credential.key);
			await this.credentials().delete(`plaid:${link.item_id}`);
			this.#sql.exec("DELETE FROM bank_links WHERE item_id = ?", link.item_id);
			this.inbox.add({ kind: "review", botId: "account", title: "A bank link was removed", detail: "Its monthly fee went unpaid for 7 days. Link it again any time." });
		}
		if (this.#sql.exec("SELECT 1 FROM bank_links LIMIT 1").toArray().length > 0) await this.#alarmAt(Math.max(now + 60_000, this.#nextBankDue()));
	}

	/** Every linked bank account, read-only, across the account's Plaid items. */
	async bankAccounts(): Promise<BankAccount[]> {
		const items = (await this.credentials().list()).filter((item) => item.providerId.startsWith("plaid:"));
		const accounts: BankAccount[] = [];
		for (const item of items) {
			const credential = (await this.credentials().read(item.providerId)) as { key?: string } | undefined;
			if (credential?.key) accounts.push(...(await this.#plaid().accounts(credential.key)));
		}
		return accounts;
	}

	// ─── Computer workspaces ──────────────────────────────────────────────────
	// Sealed here with the account's data key, which never leaves this object: 64 KiB segments and a manifest, stored
	// in R2 under the save's generation, which is never overwritten.

	/** Seals and stores the workspace `source` as generation `generation`; resolves with its manifest once complete. */
	async saveWorkspace(generation: number, source: ReadableStream<Uint8Array>, botId?: string): Promise<ArchiveManifest> {
		// A bot's own computer seals under its own id: its archive never opens as the shared computer's, or another bot's.
		const storageId = `workspace:${this.#accountId}${botId ? `:${botId}` : ""}`;
		const prefix = workspacePrefix(this.#accountId, generation, botId);
		if (await this.env.FILES.head(`${prefix}manifest`)) throw new Error(`workspace generation ${generation} already exists`);
		const sealed = sealArchive(await this.#key(), streamChunks(source), { storageId, generation });
		let index = 0;
		for await (const segment of sealed.segments) await this.env.FILES.put(`${prefix}${String(index++).padStart(8, "0")}`, segment);
		const manifest = await sealed.manifest;
		// The manifest goes last: a generation without one never finished and is never read.
		await this.env.FILES.put(`${prefix}manifest`, JSON.stringify(manifest));
		return manifest;
	}

	/** The plaintext of a stored workspace generation; the stream errors on any missing, reordered or altered segment. */
	async openWorkspace(generation: number, botId?: string): Promise<ReadableStream<Uint8Array>> {
		const prefix = workspacePrefix(this.#accountId, generation, botId);
		const stored = await this.env.FILES.get(`${prefix}manifest`);
		if (!stored) throw new Error(`no workspace generation ${generation}`);
		const manifest = JSON.parse(await stored.text()) as ArchiveManifest;
		const bucket = this.env.FILES;
		async function* segments(): AsyncIterable<Uint8Array> {
			for (let index = 0; ; index++) {
				const object = await bucket.get(`${prefix}${String(index).padStart(8, "0")}`);
				if (!object) return;
				yield new Uint8Array(await object.arrayBuffer());
			}
		}
		const plaintext = openArchive(await this.#key(), segments(), manifest)[Symbol.asyncIterator]();
		// A byte stream: RPC carries only those reliably (a plain one never delivered its end to a restore).
		return new ReadableStream({
			type: "bytes",
			async pull(controller) {
				try {
					const next = await plaintext.next();
					if (next.done) controller.close();
					else controller.enqueue(next.value);
				} catch (error) {
					controller.error(error);
				}
			},
		});
	}
}
