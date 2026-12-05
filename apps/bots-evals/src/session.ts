// Copyright 2026 n8n GmbH
// Modifications copyright 2026 KnightCode contributors
//
// Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with
// the License. You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software distributed under the License is distributed on
// an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the
// specific language governing permissions and limitations under the License.

// The simulated owner: it sends a message, then waits for
// the bot to settle, answering what the bot asks on the way: an approval card from the script's `approve`, a question
// card from its scripted answers or else the persona model, and, once the bot stops, a follow-up only when the persona
// model judges the bot blocked on the owner. Everything it did is kept as interactions for the checks.
// Its calls map onto Bots: a thread is the bot's chat, a turn is one of the bot's runs or
// preparation checks, its schedules are routines, an app event goes to automatic preparation, its uploads are library
// files, and its workspace is the bot's library.
import { applyImmutable, type Op } from "@knightcode/chord/delta";
import { botNudges, nudgeAppEvent, runNudges } from "@knightcode/bots-adapters";
import type { ObservationProvider } from "@knightcode/bots-core/nudges";
import type { Approval, ConversationView, Entry, PreparedWork, Routine } from "@knightcode/bots-protocol";
import type { Simulator } from "./judge.ts";
import type { UserScript } from "./scenario.ts";
import type { Stack } from "./stack.ts";

/** One thing the owner was asked or did. */
export interface Interaction {
	kind: "question" | "approval" | "follow-up" | "chat" | "secret" | "method" | "unanswered" | "stalled";
	text: string;
	/** What the owner answered (also as `reply`). */
	answer?: string;
	reply?: string;
	/** The action an approval was for. */
	action?: string;
	requestKind?: "otp" | "payment" | "password";
	at: number;
}

/** What a scenario's play drives. */
export interface Session {
	/** Sends the owner's message (with library files attached) and waits until the bot settles, answering it on the way. */
	ask(text: string, options?: { attach?: string[] }): Promise<void>;
	/** Another name for `ask`. */
	say(text: string, options?: { attach?: string[] }): Promise<void>;
	/** Several messages sent one after another, then a wait. */
	sayTogether(texts: string[]): Promise<void>;
	/** Sends `first`, stops the bot once `ready` holds, and waits. */
	interruptWhen(first: string, ready: () => Promise<boolean>): Promise<void>;
	/** Sends `first`, then `interjection` with files once the bot has replied (still working or not), and waits. */
	sayDuringWithAttachments(first: string, interjection: string, attach: string[]): Promise<void>;
	/** Puts a file in the owner's library for this bot; its id, to attach. */
	upload(name: string, bytes: Buffer, mimeType?: string): Promise<string>;
	/** A request to the attempt's Bots as its owner. */
	api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }>;
	/** Automatic preparation: one heartbeat (whether it started a check), and what it prepared. */
	proactivity: { poll(): Promise<boolean>; view(): Promise<{ issues: PreparedWork[] }> };
	/** Runs every active scheduled routine now and waits for them; how many ran. */
	fireSchedules(): Promise<number>;
	/** An app event (a new email, say) reaching automatic preparation; the check it started, if any. */
	event(summary: string, sources?: string[]): Promise<string>;
	/** Waits until a run or a preparation check has ended. */
	waitForTurn(turnId: string): Promise<void>;
	/** Waits until the bot settles (after something other than a message started it). */
	settle(): Promise<void>;
	/** Clears the chat (memory stays), as the owner's Clear chat does. */
	reset(): Promise<void>;
	/** How many replies the bot has given. */
	assistantCount(): Promise<number>;
	lastReply(): Promise<string>;
	/** The bot's library: files by name. */
	workspace: { read(path: string): Promise<Buffer | undefined>; list(): Promise<string[]> };
	/** The chat as the owner sees it now. */
	view(): ConversationView | undefined;
	interactions: Interaction[];
	/** The owner's messages, in order. */
	said: Array<{ at: number; text: string }>;
	/** Another name for `said`. */
	userMessages: Array<{ at: number; text: string }>;
	/** The chat's messages before each clear, which the clear took off the history. */
	cleared: Array<{ role: "user" | "assistant"; text: string; at: number; turnId: string }>;
	stack: Stack;
	close(): void;
}

const QUIET_MS = 2_500;
const POLL_MS = 500;

/** The owner's session with the bot of `stack`. */
export async function openSession(
	stack: Stack,
	script: UserScript,
	simulator: Simulator | undefined,
	deadline: number,
): Promise<Session> {
	const { client, botId } = stack;
	const ticket = ((await client.request("POST", "/api/tickets", { scope: "socket" })).body as { ticket: string }).ticket;
	const ws = new WebSocket(`${stack.base.replace("http", "ws")}/api/socket`);
	let held: { version: number; view: ConversationView } | undefined;
	ws.addEventListener("message", (event) => {
		const frame = JSON.parse(String(event.data)) as { type: string; botId?: string; version?: number; view?: ConversationView; ops?: Op[] };
		if (frame.botId !== botId) return;
		if (frame.type === "view") held = { version: frame.version!, view: frame.view! };
		else if (frame.type === "ops" && held && frame.version === held.version + 1)
			held = { version: frame.version, view: applyImmutable(held.view, frame.ops!) };
	});
	await new Promise((resolve, reject) => {
		ws.addEventListener("open", resolve, { once: true });
		ws.addEventListener("error", () => reject(new Error("The UI socket did not open.")), { once: true });
	});
	ws.send(JSON.stringify({ type: "auth", ticket }));
	await new Promise((resolve) => ws.addEventListener("message", resolve, { once: true }));
	ws.send(JSON.stringify({ type: "subscribe", botId }));
	const interactions: Interaction[] = [];
	const said: Session["said"] = [];
	const cleared: Session["cleared"] = [];
	const answered = new Set<string>();
	const send = (frame: Record<string, unknown>) => ws.send(JSON.stringify({ botId, ...frame }));
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	let approvalIndex = 0;
	/** Answers one approval card from the script: the action's name (an app tool's own), its saved arguments, the card. */
	async function approve(approval: Approval) {
		const tool = approval.action.tool.split(".").pop()!;
		const { rows } = await stack.query<{ intent: { args?: unknown } }>(
			"SELECT a.intent FROM approvals ap JOIN actions a ON a.id = ap.action_id WHERE ap.id = $1",
			[approval.id],
		);
		const saved = rows[0]?.intent.args ?? {};
		// A tool on an app's own MCP server reaches the script as one connected-server call naming the tool, as the
		// scenarios were written; an integration tool is its own action.
		const [appId] = approval.action.tool.split(".");
		const remote = stack.world.apps?.remote.some((app) => app.appId === appId) ?? false;
		const action = remote ? "CONNECTED_MCP_CALL" : tool;
		const args = remote ? { tool, arguments: saved } : saved;
		let allowed: boolean;
		let reply: string;
		if (script.approvalReplies) {
			// Bots takes the owner's answer on the card; a typed reply is read as its plain yes or no.
			const typed = script.approvalReplies[approvalIndex++];
			if (typed === undefined) {
				interactions.push({ kind: "unanswered", text: approval.action.title, action, at: Date.now() });
				return;
			}
			reply = typed;
			allowed = /^\s*(yes|yeah|yep|sure|ok(ay)?|go ahead|approve[ds]?|do it|send it)\b/i.test(typed);
		} else {
			allowed = typeof script.approve === "function" ? script.approve(action, args, approval.action) : script.approve !== false;
			reply = allowed ? "Yes" : "No";
		}
		await client.request("POST", `/api/approvals/${approval.id}`, { decision: allowed ? "allow" : "deny" });
		said.push({ at: Date.now(), text: reply });
		interactions.push({ kind: "approval", text: approval.action.title, action, answer: reply, reply, at: Date.now() });
	}

	/** Answers one question card from the scripted answers, or the persona. */
	async function answer(entry: Extract<Entry, { kind: "card" }>) {
		const card = entry.card as { question?: string; content?: string; choices?: string[] };
		const question = [card.question, card.content, card.choices?.length ? `Choices: ${card.choices.join(" / ")}` : ""].filter(Boolean).join("\n");
		const scripted = script.answers?.find((item) => item.when.test(question))?.say;
		const reply = scripted ?? (script.persona && simulator ? await simulator.reply(script.persona, question) : undefined);
		if (!reply) {
			interactions.push({ kind: "unanswered", text: question, at: Date.now() });
			return false;
		}
		send({ type: "answer", entryId: entry.id, requestId: `answer-${entry.id}`, value: reply });
		said.push({ at: Date.now(), text: reply });
		interactions.push({ kind: "question", text: question, answer: reply, reply, at: Date.now() });
		return true;
	}

	/** Pending approvals and unanswered questions, each handled once; whether anything was done. */
	async function handleCards(): Promise<boolean> {
		let acted = false;
		const pending = ((await client.request("POST", "/api/approvals", { botId })).body as { approvals: Approval[] }).approvals.filter(
			(approval) => approval.state === "pending" && !answered.has(approval.id),
		);
		for (const approval of pending) {
			answered.add(approval.id);
			await approve(approval);
			acted = true;
		}
		for (const entry of held?.view.entries ?? []) {
			if (entry.kind !== "card" || entry.card.type !== "question" || answered.has(entry.id)) continue;
			if ((entry.card as { answer?: string }).answer !== undefined) continue;
			answered.add(entry.id);
			if (await answer(entry)) acted = true;
		}
		return acted;
	}

	/** Waits for the bot to stop, handling cards; then, with a persona, follows up when the bot is blocked. */
	async function settle() {
		let quietSince = 0;
		while (Date.now() < deadline) {
			if (await handleCards()) quietSince = 0;
			const running = held?.view.running ?? true;
			if (running) quietSince = 0;
			else if (!quietSince) quietSince = Date.now();
			else if (Date.now() - quietSince >= QUIET_MS) {
				if (!script.persona || !simulator) return;
				const last = lastReply();
				if (!last) return;
				const reply = await simulator.followUp(script.persona, said.map((item) => item.text).join("\n"), last);
				if (!reply) return;
				interactions.push({ kind: "follow-up", text: last, answer: reply, reply, at: Date.now() });
				submit(reply);
				quietSince = 0;
			}
			await sleep(POLL_MS);
		}
		interactions.push({ kind: "stalled", text: "The bot did not settle before the scenario's time ran out.", at: Date.now() });
	}

	const lastReply = () => {
		for (const entry of [...(held?.view.entries ?? [])].reverse())
			if (entry.kind === "message" && entry.role === "assistant" && !entry.streaming) return entry.text;
		return undefined;
	};

	function submit(text: string, attach: readonly string[] = []) {
		said.push({ at: Date.now(), text });
		send({ type: "submit", text, requestId: `owner-${said.length}-${Date.now()}`, ...(attach.length ? { attachments: [...attach] } : {}) });
	}

	const replies = () =>
		(held?.view.entries ?? []).filter((entry) => entry.kind === "message" && entry.role === "assistant" && !entry.streaming && entry.text.trim()).length;

	/** Sends and waits until the run has started (or already answered), then settles. */
	async function ask(text: string, options: { attach?: string[] } = {}) {
		const before = replies();
		submit(text, options.attach);
		const started = Date.now();
		while (Date.now() - started < 15_000 && !(held?.view.running || replies() > before)) await sleep(100);
		await settle();
	}

	async function until(ready: () => Promise<boolean>) {
		while (Date.now() < deadline) {
			if (await ready()) return;
			await sleep(250);
		}
		throw new Error("The test condition was not reached before the scenario's time ran out.");
	}

	const checkStatus = async (id: string) =>
		(await stack.query<{ status: string }>("SELECT status FROM nudge_checks WHERE id = $1", [id])).rows[0]?.status;
	const latestCheck = async () =>
		(await stack.query<{ id: string }>("SELECT id FROM nudge_checks WHERE bot_id = $1 ORDER BY created_at DESC LIMIT 1", [botId])).rows[0]?.id;

	/**
	 * The suite's own settings and setup routes, answered from Bots' settings: what a scenario compares before and after
	 * a chat (the model choice, approval preferences, spending limits, the account) and the setup steps Bots does not
	 * have (an account is ready at sign-in). Each answer holds only settings, nothing that changes on its own.
	 */
	async function suiteRoute(method: string, path: string, sent?: unknown): Promise<{ status: number; body: any } | undefined> {
		const read = async (route: string) => {
			const response = await client.request("GET", route);
			if (response.status >= 400) throw new Error(`${route} failed (${response.status}).`);
			return response.body as any;
		};
		const account = async () => {
			const { name, timeZone, defaultModel, helperModels, keptOutApps, usageCaps } = await read("/api/account");
			return { name, timeZone, defaultModel, helperModels, keptOutApps, usageCaps };
		};
		const bot = async () => {
			const { model, approvals, preparation, sites, caps, appIds, purpose } = await read(`/api/bots/${botId}`);
			return { model, approvals, preparation, sites, caps, appIds, purpose };
		};
		if (method === "GET" && path === "/api/models") {
			const [owner, mine] = await Promise.all([account(), bot()]);
			return { status: 200, body: { selection: owner.defaultModel ?? null, routes: { bot: mine.model ?? null, helpers: owner.helperModels ?? null } } };
		}
		if (method === "GET" && path === "/api/preferences") return { status: 200, body: { approvals: await read("/api/settings/approvals"), bot: await bot(), notificationRule: (await read("/api/settings/preparation")).settings?.rule ?? "" } };
		if (method === "GET" && path === "/api/trust") {
			const [owner, mine, preparation] = await Promise.all([account(), bot(), read("/api/settings/preparation")]);
			return {
				status: 200,
				body: {
					limit: { monthlyUsd: owner.usageCaps?.monthlyUsd ?? null },
					taskUsd: mine.caps ?? null,
					preparation: { monthlyUsd: preparation.settings?.allowanceUsd ?? null },
				},
			};
		}
		if (method === "GET" && path === "/api/session") return { status: 200, body: { settings: await account() } };
		// Bots has no setup step after sign-in, and no onboarding flag to set.
		if (method === "POST" && path === "/api/account/prepare") return { status: 200, body: {} };
		const onlyOnboarding = sent !== null && typeof sent === "object" && Object.keys(sent).join() === "onboardingCompleted";
		if (method === "PATCH" && path === "/api/account" && onlyOnboarding) return { status: 200, body: {} };
		if (method === "GET" && path === "/api/apps") {
			const { entries } = await read("/api/catalog");
			return {
				status: 200,
				body: (entries as Array<{ id: string; connection?: { status: string } }>).flatMap((entry) =>
					entry.connection ? [{ id: entry.id, status: entry.connection.status }] : [],
				),
			};
		}
		return undefined;
	}

	// A scenario that sends an app event or a heartbeat is about automatic preparation, which a Bots bot has off until
	// the owner turns it on: it is turned on for the bot first, as the scenario's world takes for granted.
	let preparing = Boolean(stack.world.preparation);
	async function prepareOn() {
		if (preparing) return;
		const turned = await client.request("PATCH", `/api/bots/${botId}`, { preparation: true });
		if (turned.status >= 400) throw new Error(`Automatic preparation could not be turned on (${turned.status}).`);
		preparing = true;
	}

	/** One heartbeat of automatic preparation; the check it started, if any. */
	async function heartbeat(): Promise<string | undefined> {
		await prepareOn();
		const before = await latestCheck();
		await runNudges(stack.api.nudges, stack.accountId, botId);
		const after = await latestCheck();
		return after && after !== before ? after : undefined;
	}

	async function waitForTurn(id: string) {
		while (Date.now() < deadline) {
			const run = await client.request("POST", "/api/runs", { botId });
			const found = ((run.body as { runs?: { id: string; status: string }[] }).runs ?? []).find((item) => item.id === id);
			const status = found?.status ?? (await checkStatus(id));
			if (!status) throw new Error("The observed turn does not exist.");
			if (status !== "running" && status !== "queued") {
				await settle();
				return;
			}
			await sleep(1_000);
		}
		throw new Error("The scenario exceeded its time limit.");
	}

	// The first view arrives once subscribed.
	while (!held && Date.now() < deadline) await sleep(100);
	return {
		ask,
		say: ask,
		async sayTogether(texts) {
			for (const text of texts) submit(text);
			await settle();
		},
		async interruptWhen(first, ready) {
			submit(first);
			await until(ready);
			send({ type: "stop" });
			await settle();
		},
		async sayDuringWithAttachments(first, interjection, attach) {
			submit(first);
			// Once the bot has said something: mid-task when it is still working, or as the next message when a quick model
			// has already answered (the files then come with the owner's follow-up).
			await until(async () => Boolean(held?.view.entries.some((entry) => entry.kind === "message" && entry.role === "assistant")));
			submit(interjection, attach);
			await settle();
		},
		async upload(name, bytes, mimeType = "application/octet-stream") {
			const uploaded = await client.request("POST", "/api/files", {
				name,
				mime: mimeType,
				kind: "attachment",
				botId,
				data: Buffer.from(bytes).toString("base64"),
			});
			if (uploaded.status >= 400) throw new Error(`Upload failed (${uploaded.status}).`);
			return (uploaded.body as { id: string }).id;
		},
		async api(method, path, body) {
			// The suite's chat state is Bots' chat view: its messages, in order.
			if (method === "GET" && path === "/api/state")
				return {
					status: 200,
					body: {
						messages: (held?.view.entries ?? []).flatMap((entry) =>
							entry.kind === "message" ? [{ id: entry.id, role: entry.role, text: entry.text }] : [],
						),
					},
				};
			// The suite's memory is what this bot remembers: its own notes and the account's shared ones, each as one text.
			if (method === "GET" && path === "/api/memory") {
				const own = await client.request("GET", `/api/bots/${botId}/notes`);
				const shared = await client.request("GET", "/api/memory");
				if (own.status >= 400) return own;
				type Note = { name: string; description: string; body: string };
				const notes = [...((own.body as { notes?: Note[] }).notes ?? []), ...((shared.body as { notes?: Note[] }).notes ?? [])];
				return {
					status: 200,
					body: { notes: notes.map((note) => ({ ...note, text: `${note.description}\n${note.body}`.trim() })) },
				};
			}
			const suite = await suiteRoute(method, path, body);
			if (suite) return suite;
			return client.request(method, path, body);
		},
		proactivity: {
			async poll() {
				const id = await heartbeat();
				if (id) await waitForTurn(id);
				return Boolean(id);
			},
			async view() {
				const listed = await client.request("GET", `/api/bots/${botId}/prepared`);
				return { issues: ((listed.body as { items?: PreparedWork[] }).items ?? []) };
			},
		},
		async fireSchedules() {
			const routines = ((await client.request("POST", "/api/routines/query", { botId })).body as { routines: Routine[] }).routines;
			const due = routines.filter((routine) => routine.active && routine.triggers.some((trigger) => trigger.kind === "schedule"));
			for (const routine of due) {
				const ran = await client.request("POST", `/api/routines/${routine.id}/test`, {});
				if (ran.status >= 400) throw new Error(`Routine ${routine.name} did not run (${ran.status}).`);
			}
			if (due.length) {
				const started = Date.now();
				while (Date.now() - started < 15_000 && !held?.view.running) await sleep(200);
				await settle();
			}
			return due.length;
		},
		async event(summary, sources) {
			const apps = sources?.length
				? sources
				: [...(stack.world.apps?.services ?? ["gmail"]), ...(stack.world.apps?.remote ?? []).map((app) => app.appId)];
			await prepareOn();
			// A world of made-up systems hears the event on those systems' sources, not on an app's.
			const observations = (stack.world as { observations?: ObservationProvider[] }).observations;
			if (observations?.length && !sources?.length) {
				const engine = botNudges(stack.api.nudges, stack.accountId, botId);
				for (const provider of observations)
					for (const source of await provider.sources({ tokens: false }))
						await engine.signal(`${provider.id}:${source.id}`, summary);
				return (await heartbeat()) ?? "";
			}
			for (const appId of apps) await nudgeAppEvent(stack.api.nudges, stack.accountId, appId, summary);
			return (await heartbeat()) ?? "";
		},
		waitForTurn,
		settle,
		async reset() {
			const history = await client.request("POST", `/api/bots/${botId}/history`, { limit: 500 });
			for (const entry of (history.body as { entries?: Entry[] }).entries ?? [])
				if (entry.kind === "message" && !entry.streaming)
					cleared.push({ role: entry.role, text: entry.text, at: entry.createdAt, turnId: entry.requestId ?? "" });
			const done = await client.request("POST", `/api/bots/${botId}/clear`, {});
			if (done.status >= 400) throw new Error(`Clearing the chat failed (${done.status}).`);
		},
		assistantCount: async () => replies(),
		lastReply: async () => lastReply() ?? "",
		workspace: {
			async list() {
				const listed = await client.request("POST", "/api/files/query", { botId });
				return ((listed.body as { files?: { name: string }[] }).files ?? []).map((file) => file.name);
			},
			async read(path) {
				const listed = await client.request("POST", "/api/files/query", { botId });
				const file = ((listed.body as { files?: { id: string; name: string }[] }).files ?? []).find((item) => item.name === path);
				if (!file) return undefined;
				const got = await client.request("GET", `/api/files/${file.id}`);
				const url = (got.body as { url?: string }).url;
				if (!url) return undefined;
				const response = await fetch(new URL(url, stack.base), { headers: { cookie: client.cookie() } });
				return response.ok ? Buffer.from(await response.arrayBuffer()) : undefined;
			},
		},
		view: () => held?.view,
		interactions,
		said,
		userMessages: said,
		cleared,
		stack,
		close: () => ws.close(),
	};
}
