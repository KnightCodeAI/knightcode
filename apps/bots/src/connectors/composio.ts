// Composio, the long-tail source (spec section 9): its toolkits become catalog entries, a connection is started on
// Composio's hosted auth page, and tool calls pass through it with the user's connected account. Tokens stay with
// Composio, which the connect screen says in one line. The v3 REST shapes used here are confirmed against Composio's
// API before launch (a human task); tests run against test/emulators/composio.ts.
import type { CatalogCategory, CatalogEntry } from "@knightcode/bots-protocol";
import type { Schema } from "@knightcode/schema";
import { DEFAULT_PERMISSIONS } from "./permissions.ts";

export const COMPOSIO_NOTICE = "Connected through Composio, which holds this app's sign-in and passes the bot's requests on.";

export interface ComposioOptions {
	apiKey: string;
	/** https://backend.composio.dev/api/v3 unless set (tests point it at the emulator). */
	baseUrl?: string;
	fetch?: typeof fetch;
}

type Toolkit = { slug: string; name: string; meta?: { logo?: string; description?: string; categories?: { name: string }[] } };

export interface ComposioTool {
	slug: string;
	name: string;
	description: string;
	toolkit: { slug: string };
	input_parameters: Schema<Record<string, unknown>>;
	tags: string[];
	version: string;
}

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

export class ComposioClient {
	readonly #options: ComposioOptions;

	constructor(options: ComposioOptions) {
		this.#options = options;
	}

	async #call<T>(path: string, init: RequestInit = {}): Promise<T> {
		const response = await (this.#options.fetch ?? fetch)(`${this.#options.baseUrl ?? "https://backend.composio.dev/api/v3"}${path}`, {
			...init,
			headers: { "x-api-key": this.#options.apiKey, "content-type": "application/json", ...init.headers },
		});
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
				const category = toolkit.meta?.categories?.map((c) => CATEGORY[c.name.toLowerCase()]).find(Boolean) ?? "productivity";
				entries.push({
					id: toolkit.slug,
					name: toolkit.name,
					maker: toolkit.name,
					category,
					icon: toolkit.meta?.logo ?? "",
					description: toolkit.meta?.description ?? "",
					auth: "oauth",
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
	async connect(toolkit: string, userId: string, callbackUrl: string): Promise<{ connectionId: string; redirectUrl: string }> {
		// Composio ignores an unknown filter and lists every config, so the toolkit is checked here too: another app's
		// config would send the owner to that app's sign-in (GitHub MCP once opened Gmail's consent screen).
		const configs = await this.#call<{ items: { id: string; status: string; is_composio_managed: boolean; toolkit?: { slug: string } }[] }>(
			`/auth_configs?toolkit_slug=${encodeURIComponent(toolkit)}`,
		);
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

	/** Gets the current schema and permission annotations of one tool. */
	async tool(slug: string): Promise<ComposioTool> {
		return this.#call<ComposioTool>(`/tools/${encodeURIComponent(slug)}`);
	}

	async execute(tool: string, input: { connectionId: string; userId: string; args: Record<string, unknown>; version?: string }) {
		const body = await this.#call<{ data: unknown; successful: boolean; error?: string | null }>(`/tools/execute/${encodeURIComponent(tool)}`, {
			method: "POST",
			body: JSON.stringify({ connected_account_id: input.connectionId, user_id: input.userId, arguments: input.args, ...(input.version ? { version: input.version } : {}) }),
		});
		if (!body.successful) throw new Error(body.error ?? "the Composio call failed");
		return body.data;
	}
}
