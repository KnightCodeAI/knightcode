// The integration/composio provider: Composio, the long-tail source of the connector catalog (spec section 9). Its
// toolkits become catalog entries, a connection is started on Composio's hosted auth page, and tool calls pass through
// it with the user's connected account. Tokens stay with Composio, which the connect screen says in one line. Copied
// from the Worker's connectors/composio.ts; it now implements the IntegrationProvider port. The v3 REST shapes used
// here are confirmed against Composio's API before launch (a human task); tests run against the Composio emulator.
import { createHash } from "node:crypto";
import type { CatalogCategory, CatalogEntry } from "@knightcode/bots-protocol";
import { DEFAULT_PERMISSIONS } from "@knightcode/bots-core/connectors";
import type {
	IntegrationProvider,
	IntegrationTool,
	IntegrationTriggerInstance,
	IntegrationTriggerType,
} from "@knightcode/bots-ports";

export const COMPOSIO_NOTICE =
	"Connected through Composio, which holds this app's sign-in and passes the bot's requests on.";

export interface ComposioOptions {
	apiKey: string;
	/** https://backend.composio.dev/api/v3 unless set (tests point it at the emulator). */
	baseUrl?: string;
	fetch?: typeof fetch;
	/**
	 * Puts a file's bytes at the address Composio's answer names. That address is not trusted, so the server passes a
	 * fetch that reaches public addresses only (as Composio's SDK guards it); `fetch` otherwise.
	 */
	uploadFetch?: (url: URL, init: RequestInit) => Promise<Response>;
}

type Toolkit = {
	slug: string;
	name: string;
	/** Every way the app can be signed in to, and the ones Composio runs the sign-in for (its own OAuth client). */
	auth_schemes?: string[];
	composio_managed_auth_schemes?: string[];
	meta?: { logo?: string; description?: string; categories?: { name: string }[] };
};

/**
 * How the owner connects a toolkit: Composio's hosted sign-in when it manages one, else the owner's own API key.
 * Undefined when neither works (an OAuth app that needs a client of its own, a username and password): such a toolkit
 * is not offered, since nothing on the connect screen could connect it.
 */
export const toolkitAuth = (
	toolkit: Pick<Toolkit, "auth_schemes" | "composio_managed_auth_schemes">,
): "oauth" | "api_key" | undefined =>
	toolkit.composio_managed_auth_schemes?.length
		? "oauth"
		: toolkit.auth_schemes?.includes("API_KEY")
			? "api_key"
			: undefined;

export type ComposioTool = IntegrationTool;
export type ComposioTriggerType = IntegrationTriggerType;
export type ComposioTriggerInstance = IntegrationTriggerInstance;

const CATEGORY: Record<string, CatalogCategory> = {
	"developer tools": "developer",
	productivity: "productivity",
	crm: "crm-sales",
	sales: "crm-sales",
	marketing: "marketing-social",
	"social media": "marketing-social",
	support: "support",
	"human resources": "hr",
	hr: "hr",
	finance: "finance",
	accounting: "finance",
	analytics: "data",
	data: "data",
	seo: "seo",
};

export class ComposioClient implements IntegrationProvider {
	readonly #options: ComposioOptions;

	constructor(options: ComposioOptions) {
		this.#options = options;
	}

	async #call<T>(path: string, init: RequestInit = {}): Promise<T> {
		const response = await (this.#options.fetch ?? fetch)(
			`${this.#options.baseUrl ?? "https://backend.composio.dev/api/v3"}${path}`,
			{
				...init,
				headers: { "x-api-key": this.#options.apiKey, "content-type": "application/json", ...init.headers },
			},
		);
		if (!response.ok) throw new Error(`Composio answered ${response.status}`);
		return (await response.json()) as T;
	}

	/** Revokes one connected account; true when Composio no longer has it. */
	async deleteConnection(id: string): Promise<boolean> {
		const response = await (this.#options.fetch ?? fetch)(
			`${this.#options.baseUrl ?? "https://backend.composio.dev/api/v3"}/connected_accounts/${encodeURIComponent(id)}`,
			{ method: "DELETE", headers: { "x-api-key": this.#options.apiKey } },
		);
		return response.ok || response.status === 404;
	}

	/** Every toolkit, as catalog entries (Composio is the last source, so overlaps lose to the others). */
	async catalog(): Promise<CatalogEntry[]> {
		const entries: CatalogEntry[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 20; page++) {
			const body = await this.#call<{ items: Toolkit[]; next_cursor?: string | null }>(
				`/toolkits?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
			);
			for (const toolkit of body.items) {
				const auth = toolkitAuth(toolkit);
				if (!auth) continue;
				const category =
					toolkit.meta?.categories?.map((c) => CATEGORY[c.name.toLowerCase()]).find(Boolean) ?? "productivity";
				entries.push({
					id: toolkit.slug,
					name: toolkit.name,
					maker: toolkit.name,
					category,
					icon: toolkit.meta?.logo ?? "",
					description: toolkit.meta?.description ?? "",
					auth,
					skills: [],
					permissions: DEFAULT_PERMISSIONS,
					notice: COMPOSIO_NOTICE,
				});
			}
			cursor = body.next_cursor ?? undefined;
			if (!cursor) break;
		}
		return entries;
	}

	/** Starts hosted OAuth for a toolkit, resolving its managed auth config before linking the user's account. */
	async connect(
		toolkit: string,
		userId: string,
		callbackUrl: string,
	): Promise<{ connectionId: string; redirectUrl: string }> {
		// Composio ignores an unknown filter and lists every config, so the toolkit is checked here too: another app's
		// config would send the owner to that app's sign-in (GitHub MCP once opened Gmail's consent screen).
		const configs = await this.#call<{
			items: { id: string; status: string; is_composio_managed: boolean; toolkit?: { slug: string } }[];
		}>(`/auth_configs?toolkit_slug=${encodeURIComponent(toolkit)}`);
		let authConfigId = configs.items.find(
			(config) => config.toolkit?.slug === toolkit && config.status === "ENABLED" && config.is_composio_managed,
		)?.id;
		if (!authConfigId) {
			const created = await this.#call<{ auth_config: { id: string } }>("/auth_configs", {
				method: "POST",
				body: JSON.stringify({ toolkit: { slug: toolkit }, auth_config: { type: "use_composio_managed_auth" } }),
			});
			authConfigId = created.auth_config.id;
		}
		const body = await this.#call<{ connected_account_id: string; redirect_url: string }>("/connected_accounts/link", {
			method: "POST",
			body: JSON.stringify({ auth_config_id: authConfigId, user_id: userId, callback_url: callbackUrl }),
		});
		return { connectionId: body.connected_account_id, redirectUrl: body.redirect_url };
	}

	/**
	 * Connects a toolkit that has no Composio-managed sign-in with the owner's own API key; the connection is usable at
	 * once. Composio keeps the key, as it keeps OAuth tokens.
	 */
	async connectWithKey(toolkit: string, userId: string, apiKey: string): Promise<{ connectionId: string }> {
		const detail = await this.#call<{
			name: string;
			auth_config_details?: {
				mode: string;
				fields?: { connected_account_initiation?: { required?: { name: string; displayName?: string }[] } };
			}[];
		}>(`/toolkits/${encodeURIComponent(toolkit)}`);
		const fields = detail.auth_config_details?.find((mode) => mode.mode === "API_KEY")?.fields
			?.connected_account_initiation?.required;
		// ponytail: one key field only. A toolkit that also asks for a subdomain or an id is refused by name; add those
		// fields to the connect screen when such an app is wanted.
		if (fields?.length !== 1)
			throw new Error(
				fields?.length
					? `${detail.name} needs more than an API key (${fields.map((field) => field.displayName ?? field.name).join(", ")}), so it cannot be connected here yet.`
					: `${detail.name} cannot be connected with an API key.`,
			);
		const configs = await this.#call<{
			items: {
				id: string;
				status: string;
				is_composio_managed: boolean;
				auth_scheme?: string;
				toolkit?: { slug: string };
			}[];
		}>(`/auth_configs?toolkit_slug=${encodeURIComponent(toolkit)}`);
		let authConfigId = configs.items.find(
			(config) =>
				config.toolkit?.slug === toolkit &&
				config.status === "ENABLED" &&
				!config.is_composio_managed &&
				config.auth_scheme === "API_KEY",
		)?.id;
		if (!authConfigId) {
			const created = await this.#call<{ auth_config: { id: string } }>("/auth_configs", {
				method: "POST",
				body: JSON.stringify({
					toolkit: { slug: toolkit },
					auth_config: { type: "use_custom_auth", authScheme: "API_KEY", credentials: {} },
				}),
			});
			authConfigId = created.auth_config.id;
		}
		const body = await this.#call<{ id: string }>("/connected_accounts", {
			method: "POST",
			body: JSON.stringify({
				auth_config: { id: authConfigId },
				connection: { user_id: userId, state: { authScheme: "API_KEY", val: { [fields[0]!.name]: apiKey } } },
			}),
		});
		return { connectionId: body.id };
	}

	/** Reads the provider's connection state without exposing its credentials to the client. */
	async connectionStatus(id: string): Promise<string> {
		const body = await this.#call<{ status: string }>(`/connected_accounts/${encodeURIComponent(id)}`);
		return body.status;
	}

	/** Lists a toolkit's tool definitions for lazy registration with the bot. */
	async tools(toolkit: string): Promise<ComposioTool[]> {
		const tools: ComposioTool[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 20; page++) {
			const body = await this.#call<{ items: ComposioTool[]; next_cursor?: string | null }>(
				`/tools?toolkit_slug=${encodeURIComponent(toolkit)}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
			);
			tools.push(...body.items);
			cursor = body.next_cursor ?? undefined;
			if (!cursor) break;
		}
		return tools;
	}

	/** Every item of a cursor-paged list. */
	async #all<T>(path: string): Promise<T[]> {
		const items: T[] = [];
		let cursor: string | undefined;
		for (let page = 0; page < 20; page++) {
			const body = await this.#call<{ items: T[]; next_cursor?: string | null }>(
				`${path}&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
			);
			items.push(...body.items);
			cursor = body.next_cursor ?? undefined;
			if (!cursor) break;
		}
		return items;
	}

	/** Event types a toolkit offers (all pages), filtered to that toolkit. */
	async triggerTypes(toolkit: string): Promise<ComposioTriggerType[]> {
		const items = await this.#all<{
			slug: string;
			name: string;
			description?: string;
			toolkit?: { slug?: string };
			config?: { required?: string[] };
		}>(`/triggers_types?toolkit_slugs=${encodeURIComponent(toolkit)}`);
		// Composio has ignored a list filter before (see `connect`), so the toolkit is checked here too.
		const prefix = `${toolkit.toUpperCase()}_`;
		return items
			.filter((item) =>
				item.toolkit?.slug ? item.toolkit.slug.toLowerCase() === toolkit.toLowerCase() : item.slug.startsWith(prefix),
			)
			.map((item) => ({
				slug: item.slug,
				name: item.name,
				description: item.description ?? "",
				requiresConfig: (item.config?.required?.length ?? 0) > 0,
			}));
	}

	/** Active trigger instances owned by `userId` (all pages). */
	async triggerInstances(userId: string): Promise<ComposioTriggerInstance[]> {
		const items = await this.#all<{
			id: string;
			trigger_name: string;
			connected_account_id: string;
			user_id?: string;
			disabled_at?: string | null;
		}>(`/trigger_instances/active?user_ids=${encodeURIComponent(userId)}`);
		// The owner is checked here too: an ignored filter would hand over, and then delete, every account's instances.
		return items
			.filter((item) => item.user_id === userId)
			.map((item) => ({
				id: item.id,
				slug: item.trigger_name,
				connectedAccountId: item.connected_account_id,
				disabled: !!item.disabled_at,
			}));
	}

	/** Registers an event on a connected account (or returns the instance already there); the instance's id. */
	async upsertTrigger(slug: string, input: { connectedAccountId: string; userId: string }): Promise<string> {
		const body = await this.#call<{ trigger_id: string }>(`/trigger_instances/${encodeURIComponent(slug)}/upsert`, {
			method: "POST",
			body: JSON.stringify({
				connected_account_id: input.connectedAccountId,
				user_id: input.userId,
				trigger_config: {},
			}),
		});
		return body.trigger_id;
	}

	/** Removes a trigger instance; true when Composio no longer has it (an unknown id answers 404 or 410). */
	async deleteTrigger(id: string): Promise<boolean> {
		const response = await (this.#options.fetch ?? fetch)(
			`${this.#options.baseUrl ?? "https://backend.composio.dev/api/v3"}/trigger_instances/manage/${encodeURIComponent(id)}`,
			{ method: "DELETE", headers: { "x-api-key": this.#options.apiKey } },
		);
		return response.ok || response.status === 404 || response.status === 410;
	}

	/** Gets the current schema and permission annotations of one tool. */
	async tool(slug: string): Promise<ComposioTool> {
		return this.#call<ComposioTool>(`/tools/${encodeURIComponent(slug)}`);
	}

	async execute(
		tool: string,
		input: { connectionId: string; userId: string; args: Record<string, unknown>; version?: string },
	): Promise<unknown> {
		const body = await this.#call<{ data: unknown; successful: boolean; error?: string | null; logId?: string }>(
			`/tools/execute/${encodeURIComponent(tool)}`,
			{
				method: "POST",
				body: JSON.stringify({
					connected_account_id: input.connectionId,
					user_id: input.userId,
					arguments: input.args,
					...(input.version ? { version: input.version } : {}),
				}),
			},
		);
		if (!body.successful) throw new Error(composioFailure(tool, body));
		return body.data;
	}

	/**
	 * Stages a file for a tool's file parameter as Composio's SDK does: a presigned upload for the file's MD5, the bytes
	 * put there, and `{ name, mimetype, s3key }` for the tool. Files API is on v3.1.
	 */
	async upload(input: {
		toolkit: string;
		tool: string;
		name: string;
		mimeType: string;
		bytes: Uint8Array;
	}): Promise<Record<string, unknown>> {
		const base = this.#options.baseUrl ?? "https://backend.composio.dev/api/v3";
		const response = await (this.#options.fetch ?? fetch)(`${base.replace(/\/v3$/, "/v3.1")}/files/upload/request`, {
			method: "POST",
			headers: { "x-api-key": this.#options.apiKey, "content-type": "application/json" },
			body: JSON.stringify({
				filename: input.name,
				mimetype: input.mimeType,
				md5: createHash("md5").update(input.bytes).digest("hex"),
				tool_slug: input.tool,
				toolkit_slug: input.toolkit,
			}),
		});
		if (!response.ok) throw new Error(`Composio answered ${response.status} to the file upload`);
		const staged = (await response.json()) as { key?: string; new_presigned_url?: string };
		if (!staged.key || !staged.new_presigned_url) throw new Error("Composio gave no place to upload the file");
		const target = new URL(staged.new_presigned_url);
		// The bytes go only to an HTTPS address (an emulator on plain HTTP serves the API on plain HTTP too).
		if (target.protocol !== "https:" && target.protocol !== new URL(base).protocol)
			throw new Error("Composio gave an upload address that is not HTTPS");
		const put = await (this.#options.uploadFetch ?? this.#options.fetch ?? fetch)(target, {
			method: "PUT",
			headers: { "content-type": input.mimeType },
			body: input.bytes as Uint8Array<ArrayBuffer>,
		});
		if (!put.ok) throw new Error(`The file upload answered ${put.status}`);
		return { name: input.name, mimetype: input.mimeType, s3key: staged.key };
	}
}

/**
 * What a failed Composio call says to the bot: the app's own error and, when it gave them, the permissions the action
 * needed and the connection has. A missing permission (a scope the sign-in did not grant) is said as that, since
 * trying again cannot help: the owner connects the app again and grants it.
 */
export function composioFailure(tool: string, body: { data?: unknown; error?: string | null; logId?: string }): string {
	const data = body.data && typeof body.data === "object" ? (body.data as Record<string, unknown>) : {};
	const said = (value: unknown) => (typeof value === "string" ? value : value == null ? "" : JSON.stringify(value));
	const detail = [...new Set([body.error, data.error, data.message].map(said).filter(Boolean))].join("; ");
	const scopes = ["needed", "provided"].flatMap((field) => {
		const value = said(data[field]);
		return value ? [`${field}: ${value.slice(0, 500)}`] : [];
	});
	const text = [...scopes, detail || "the Composio call failed"].join("; ").slice(0, 2000);
	const missingScope =
		/\b(?:missing_scope|insufficient_scope|ACCESS_TOKEN_SCOPE_INSUFFICIENT)\b|insufficient (?:authentication )?scopes/i.test(
			detail,
		);
	if (!missingScope) return `${tool} failed: ${text}`;
	return `${tool} failed: the app is connected without a permission this action needs (${text}). Trying again will not help. Tell the owner: connecting the app again in Connect apps and granting that permission fixes it; if its sign-in does not ask for it, the app's sign-in settings must add it first.`;
}
