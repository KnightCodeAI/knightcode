// The public API: scripts and other agents reach the account's bots with an API key (`Authorization: Bearer kcb_…`).
// `/v1/bots` lists them, `/v1/bots/:bot/messages` reads a chat, `/v1/bots/:bot/work` sends work (and waits for the
// answer when asked), `/v1/work/:id` reads it back. `/v1/mcp` is the same as an MCP server (streamable HTTP, JSON
// answers), for agents. Work reaches the bot as a chat app's message does, so pause, caps and approvals apply as
// usual: a card waits for the owner in the app, and a key can never answer one, read a credential or change a setting.
import type { Context, Hono } from "hono";
import type { ApiTask, Bot } from "@knightcode/bots-protocol";
import {
	API_TASK_TEXT_MAX,
	API_TASKS_PER_HOUR,
	apiTasksLastHour,
	bearerKey,
	createApiTask,
	type KeyPrincipal,
	keyPrincipal,
	keyReaches,
	listApiTasks,
	readApiTask,
} from "@knightcode/bots-core/api";
import { listBots } from "@knightcode/bots-core/bots";
import type { ChannelRouting } from "@knightcode/bots-core/channels";
import { viewOfFrames } from "@knightcode/bots-core/threads";
import { framesSince } from "@knightcode/bots-db";
import type { Database } from "@knightcode/bots-ports";
import type pg from "pg";

export interface PublicApiDependencies {
	pool: pg.Pool;
	database: Database;
	/** Hands work to its bot as a chat's message. */
	toBot: ChannelRouting["toBot"];
	/** The site's origin, for links back to a bot's chat. */
	appOrigin: string;
}

/** Requests per key per minute, on this process. */
const REQUESTS_PER_MINUTE = 120;
/** The longest a request waits for an answer: REST, and MCP (whose clients often give up at a minute). */
const WAIT_MAX_S = 120;
const MCP_WAIT_MAX_S = 50;

class ApiProblem extends Error {
	readonly status: 400 | 401 | 403 | 404 | 429;
	readonly code: string;
	readonly retryAfter: number | undefined;
	constructor(status: ApiProblem["status"], code: string, message: string, retryAfter?: number) {
		super(message);
		this.status = status;
		this.code = code;
		this.retryAfter = retryAfter;
	}
}

/** A bot as the API shows it. */
const publicBot = (bot: Bot) => ({
	id: bot.id,
	name: bot.name,
	purpose: bot.purpose,
	status: bot.status,
	paused: bot.paused === true,
});

/** A piece of work as the API shows it, with where the owner answers when it waits on them. */
const publicTask = (task: ApiTask, appOrigin: string) => ({
	...task,
	chat: `${appOrigin}/bots/${encodeURIComponent(task.botId)}`,
});

/** Mounts `/v1/*` on `app`. */
export function mountPublicApi(app: Hono, deps: PublicApiDependencies): void {
	const recent = new Map<string, number[]>();
	const authorize = async (c: Context): Promise<KeyPrincipal> => {
		const key = bearerKey(c.req.header("authorization"));
		const principal = key ? await keyPrincipal(deps.database, key) : undefined;
		if (!principal) throw new ApiProblem(401, "unauthorized", "Send a live API key as `Authorization: Bearer kcb_…` (Settings, API keys).");
		const now = Date.now();
		const window = (recent.get(principal.keyId) ?? []).filter((at) => now - at < 60_000);
		if (window.length >= REQUESTS_PER_MINUTE) throw new ApiProblem(429, "rate_limited", `At most ${REQUESTS_PER_MINUTE} requests a minute per key.`, 60);
		window.push(now);
		recent.set(principal.keyId, window);
		return principal;
	};
	const handle =
		(run: (c: Context, principal: KeyPrincipal) => Promise<Response>) =>
		async (c: Context): Promise<Response> => {
			try {
				return await run(c, await authorize(c));
			} catch (error) {
				if (error instanceof ApiProblem)
					return c.json({ error: error.code, message: error.message }, error.status, {
						"cache-control": "no-store",
						...(error.retryAfter ? { "retry-after": String(error.retryAfter) } : {}),
					});
				console.error("public api", error);
				return c.json({ error: "failed", message: "Something went wrong on our side. Try again." }, 500);
			}
		};
	const api = publicOperations(deps);

	app.get(
		"/v1/bots",
		handle(async (c, principal) => c.json({ bots: await api.bots(principal) })),
	);
	app.get(
		"/v1/bots/:bot/messages",
		handle(async (c, principal) => c.json({ messages: await api.messages(principal, c.req.param("bot") ?? "", Number(c.req.query("limit") ?? 20)) })),
	);
	app.post(
		"/v1/bots/:bot/work",
		handle(async (c, principal) => {
			const body = (await c.req.json().catch(() => ({}))) as { text?: unknown; wait?: unknown };
			const task = await api.send(principal, c.req.param("bot") ?? "", body.text, waitSeconds(body.wait, WAIT_MAX_S));
			return c.json({ work: task }, 201);
		}),
	);
	app.get(
		"/v1/work",
		handle(async (c, principal) => c.json({ work: await api.list(principal, Number(c.req.query("limit") ?? 20)) })),
	);
	app.get(
		"/v1/work/:id",
		handle(async (c, principal) => c.json({ work: await api.read(principal, c.req.param("id") ?? "", waitSeconds(c.req.query("wait"), WAIT_MAX_S)) })),
	);
	app.post(
		"/v1/mcp",
		handle(async (c, principal) => {
			const message = (await c.req.json().catch(() => undefined)) as JsonRpc | JsonRpc[] | undefined;
			if (!message) return c.json(rpcError(null, -32700, "Parse error"), 400);
			const answers = (await Promise.all((Array.isArray(message) ? message : [message]).map((one) => mcpCall(api, principal, one)))).filter(
				(answer): answer is object => answer !== undefined,
			);
			if (answers.length === 0) return c.body(null, 202);
			return c.json(Array.isArray(message) ? answers : answers[0]);
		}),
	);
	// No server-sent stream: every answer comes back on its own request.
	app.on(["GET", "DELETE"], "/v1/mcp", (c) => c.json({ error: "method_not_allowed" }, 405, { allow: "POST" }));
	app.all("/v1/*", (c) => c.json({ error: "not_found", message: "See /v1/bots, /v1/bots/:bot/messages, /v1/bots/:bot/work, /v1/work/:id and /v1/mcp." }, 404));
}

/** `wait` as whole seconds, at most `max`. */
function waitSeconds(value: unknown, max: number): number {
	const seconds = Math.floor(Number(value ?? 0));
	return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, max) : 0;
}

/** What the API and the MCP server both do. */
function publicOperations(deps: PublicApiDependencies) {
	const { database } = deps;
	const accountBots = async (principal: KeyPrincipal) =>
		(await database.account(principal.accountId, (sql) => listBots(sql, principal.accountId, false))).bots.filter((bot) => keyReaches(principal, bot.id));
	/** A bot by id or by name (any case). */
	const findBot = async (principal: KeyPrincipal, ref: string) => {
		const wanted = ref.trim().toLowerCase();
		const bot = (await accountBots(principal)).find((one) => one.id === ref || one.name.trim().toLowerCase() === wanted);
		if (!bot) throw new ApiProblem(404, "bot_not_found", `No bot named "${ref.slice(0, 60)}" that this key reaches. GET /v1/bots lists them.`);
		return bot;
	};
	const finished = (task: ApiTask) => task.status === "done" || task.status === "failed" || task.status === "waiting";
	/** The task, once it is done, failed or waits on the owner, or after `wait` seconds. */
	const waitFor = async (principal: KeyPrincipal, id: string, wait: number) => {
		const until = Date.now() + wait * 1000;
		for (;;) {
			const task = await database.account(principal.accountId, (sql) => readApiTask(sql, id, principal.keyId));
			if (!task) throw new ApiProblem(404, "work_not_found", "No such work sent with this key.");
			if (finished(task) || Date.now() >= until) return publicTask(task, deps.appOrigin);
			await new Promise((resolve) => setTimeout(resolve, 1000));
		}
	};
	return {
		bots: async (principal: KeyPrincipal) => (await accountBots(principal)).map(publicBot),
		messages: async (principal: KeyPrincipal, ref: string, limit: number) => {
			const bot = await findBot(principal, ref);
			const count = Number.isFinite(limit) ? Math.min(Math.max(Math.floor(limit), 1), 100) : 20;
			const view = viewOfFrames(await framesSince(deps.pool, principal.accountId, bot.id, undefined));
			return view.entries
				.flatMap((entry) => (entry.kind === "message" ? [{ id: entry.id, from: entry.role === "user" ? "owner" : "bot", text: entry.text, at: entry.createdAt }] : []))
				.slice(-count);
		},
		send: async (principal: KeyPrincipal, ref: string, text: unknown, wait: number) => {
			if (principal.scope !== "work") throw new ApiProblem(403, "read_only_key", "This key only reads. Make a key that sends work in Settings, API keys.");
			if (typeof text !== "string" || !text.trim()) throw new ApiProblem(400, "bad_request", "Send the work as `text`.");
			if (text.length > API_TASK_TEXT_MAX) throw new ApiProblem(400, "too_long", `Work goes up to ${API_TASK_TEXT_MAX} characters.`);
			const bot = await findBot(principal, ref);
			const task = await database.account(principal.accountId, async (sql) => {
				if ((await apiTasksLastHour(sql, principal.keyId)) >= API_TASKS_PER_HOUR) return undefined;
				return createApiTask(sql, principal.accountId, { botId: bot.id, keyId: principal.keyId, text: text.trim() });
			});
			if (!task) throw new ApiProblem(429, "rate_limited", `At most ${API_TASKS_PER_HOUR} pieces of work an hour per key.`, 300);
			await deps.toBot(
				{ channel: "api", externalChat: task.id, accountId: principal.accountId, botId: bot.id, mode: "direct" },
				{ channel: "api", externalChat: task.id, externalUser: principal.keyId, text: task.text, messageId: task.id },
				{ outside: principal.outside },
			);
			return wait > 0 ? waitFor(principal, task.id, wait) : publicTask((await database.account(principal.accountId, (sql) => readApiTask(sql, task.id)))!, deps.appOrigin);
		},
		read: (principal: KeyPrincipal, id: string, wait: number) => waitFor(principal, id, wait),
		list: async (principal: KeyPrincipal, limit: number) =>
			(await database.account(principal.accountId, (sql) => listApiTasks(sql, { keyId: principal.keyId, limit: Number.isFinite(limit) ? limit : 20 }))).map((task) =>
				publicTask(task, deps.appOrigin),
			),
	};
}

type Operations = ReturnType<typeof publicOperations>;

interface JsonRpc {
	jsonrpc?: string;
	id?: string | number | null;
	method?: string;
	params?: Record<string, unknown>;
}

const rpcError = (id: JsonRpc["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

/** The MCP protocol versions this server speaks, newest first. */
const MCP_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const MCP_TOOLS = [
	{
		name: "list_bots",
		description: "List the owner's KnightCode bots this key reaches: id, name, what each is for, and whether it is working or paused.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
		annotations: { readOnlyHint: true },
	},
	{
		name: "read_chat",
		description: "Read the latest messages of a bot's chat with its owner (newest last).",
		inputSchema: {
			type: "object",
			properties: { bot: { type: "string", description: "The bot's name or id." }, limit: { type: "number", description: "How many messages, 1 to 100 (default 20)." } },
			required: ["bot"],
			additionalProperties: false,
		},
		annotations: { readOnlyHint: true },
	},
	{
		name: "send_work",
		description:
			"Give a bot a piece of work in plain words and wait for its answer. If the bot needs the owner's approval it waits for them in the KnightCode app: the result then says so; check back later with check_work.",
		inputSchema: {
			type: "object",
			properties: {
				bot: { type: "string", description: "The bot's name or id." },
				text: { type: "string", description: "The work, as you would write it to the bot." },
				wait_seconds: { type: "number", description: `How long to wait for the answer, 0 to ${MCP_WAIT_MAX_S} (default ${MCP_WAIT_MAX_S}).` },
			},
			required: ["bot", "text"],
			additionalProperties: false,
		},
		annotations: { readOnlyHint: false, openWorldHint: true },
	},
	{
		name: "check_work",
		description: "Read a piece of work sent earlier: its status (queued, working, waiting on the owner, done, failed) and the bot's answer.",
		inputSchema: {
			type: "object",
			properties: { work_id: { type: "string" }, wait_seconds: { type: "number", description: `Wait up to this long for it to finish, 0 to ${MCP_WAIT_MAX_S}.` } },
			required: ["work_id"],
			additionalProperties: false,
		},
		annotations: { readOnlyHint: true },
	},
	{
		name: "list_work",
		description: "The latest work sent with this key, newest first.",
		inputSchema: { type: "object", properties: { limit: { type: "number" } }, additionalProperties: false },
		annotations: { readOnlyHint: true },
	},
];

/** One JSON-RPC message to the MCP server; undefined for a notification. */
async function mcpCall(api: Operations, principal: KeyPrincipal, message: JsonRpc): Promise<object | undefined> {
	if (message.id === undefined || message.id === null) return undefined;
	const { id } = message;
	switch (message.method) {
		case "initialize": {
			const asked = String(message.params?.protocolVersion ?? "");
			return {
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion: MCP_VERSIONS.includes(asked) ? asked : MCP_VERSIONS[0],
					capabilities: { tools: { listChanged: false } },
					serverInfo: { name: "knightcode-bots", title: "KnightCode Bots", version: "1.0.0" },
					instructions:
						"Use list_bots to see the owner's bots, send_work to give one a task and get its answer, check_work for work still going. Approvals stay with the owner: when a bot waits on one, tell the user to answer it in the KnightCode app.",
				},
			};
		}
		case "ping":
			return { jsonrpc: "2.0", id, result: {} };
		case "tools/list":
			return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
		case "tools/call": {
			const name = String(message.params?.name ?? "");
			const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
			try {
				const result =
					name === "list_bots"
						? { bots: await api.bots(principal) }
						: name === "read_chat"
							? { messages: await api.messages(principal, String(args.bot ?? ""), Number(args.limit ?? 20)) }
							: name === "send_work"
								? { work: await api.send(principal, String(args.bot ?? ""), args.text, waitSeconds(args.wait_seconds ?? MCP_WAIT_MAX_S, MCP_WAIT_MAX_S)) }
								: name === "check_work"
									? { work: await api.read(principal, String(args.work_id ?? ""), waitSeconds(args.wait_seconds, MCP_WAIT_MAX_S)) }
									: name === "list_work"
										? { work: await api.list(principal, Number(args.limit ?? 20)) }
										: undefined;
				if (!result) return rpcError(id, -32602, `Unknown tool ${name}`);
				return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: mcpText(result) }], structuredContent: result } };
			} catch (error) {
				if (error instanceof ApiProblem) return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: error.message }], isError: true } };
				throw error;
			}
		}
		default:
			return rpcError(id, -32601, `Method not found: ${message.method ?? ""}`);
	}
}

/** A tool result as words an agent reads at a glance, the whole record after it. */
function mcpText(result: Record<string, unknown>): string {
	const work = result.work as (ApiTask & { chat: string }) | undefined;
	if (work && !Array.isArray(work)) {
		const head =
			work.status === "done"
				? `Done. The bot answered:\n${work.reply || "(no words)"}`
				: work.status === "waiting"
					? `Waiting on the owner: ${work.note ?? "a card in the app"}. Ask them to answer it in the KnightCode app, then check_work ${work.id}.`
					: work.status === "failed"
						? `Not taken: ${work.note ?? "the bot could not take it"}.`
						: `Still ${work.status}${work.progress.length ? ` (latest: ${work.progress.at(-1)})` : ""}. Call check_work with work_id ${work.id}.`;
		return `${head}\n\n${JSON.stringify(work, null, 2)}`;
	}
	return JSON.stringify(result, null, 2);
}
