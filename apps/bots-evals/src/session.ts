// The simulated owner (The reference project's evals/src/session.ts, rebuilt over Bots' UI socket): it sends a message, then waits for
// the bot to settle, answering what the bot asks on the way: an approval card from the script's `approve`, a question
// card from its scripted answers or else the persona model, and, once the bot stops, a follow-up only when the persona
// model judges the bot blocked on the owner. Everything it did is kept as interactions for the checks.
import { applyImmutable, type Op } from "@knightcode/chord/delta";
import type { Approval, ConversationView, Entry } from "@knightcode/bots-protocol";
import type { Simulator } from "./judge.ts";
import type { UserScript } from "./scenario.ts";
import type { Stack } from "./stack.ts";

/** One thing the owner was asked or did. */
export interface Interaction {
	kind: "question" | "approval" | "follow-up" | "unanswered" | "stalled";
	text: string;
	answer?: string;
	at: number;
}

/** What a scenario's play drives. */
export interface Session {
	/** Sends the owner's message and waits until the bot settles, answering it on the way. */
	ask(text: string): Promise<void>;
	/** Waits until the bot settles (after something other than a message started it). */
	settle(): Promise<void>;
	/** The chat as the owner sees it now. */
	view(): ConversationView | undefined;
	interactions: Interaction[];
	/** The owner's messages, in order. */
	said: Array<{ at: number; text: string }>;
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
	const answered = new Set<string>();
	const send = (frame: Record<string, unknown>) => ws.send(JSON.stringify({ botId, ...frame }));
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	/** Answers one approval card from the script. */
	async function approve(approval: Approval) {
		const allowed =
			typeof script.approve === "function"
				? script.approve({ tool: approval.action.tool, title: approval.action.title, ...(approval.action.target ? { target: approval.action.target } : {}) })
				: script.approve === true;
		await client.request("POST", `/api/approvals/${approval.id}`, { decision: allowed ? "allow" : "deny" });
		interactions.push({ kind: "approval", text: approval.action.title, answer: allowed ? "allow" : "deny", at: Date.now() });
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
		interactions.push({ kind: "question", text: question, answer: reply, at: Date.now() });
		return true;
	}

	/** Pending approvals and unanswered questions, each handled once; whether anything was done. */
	async function handleCards(): Promise<boolean> {
		let acted = false;
		const pending = ((await client.request("GET", `/api/approvals?botId=${botId}`)).body as { approvals: Approval[] }).approvals.filter(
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
				interactions.push({ kind: "follow-up", text: last, answer: reply, at: Date.now() });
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

	function submit(text: string) {
		said.push({ at: Date.now(), text });
		send({ type: "submit", text, requestId: `owner-${said.length}-${Date.now()}` });
	}

	// The first view arrives once subscribed.
	while (!held && Date.now() < deadline) await sleep(100);
	return {
		async ask(text) {
			submit(text);
			// The run starts after the message lands: wait until the view shows it running or answered.
			const started = Date.now();
			while (Date.now() - started < 15_000 && !(held?.view.running || lastReply())) await sleep(100);
			await settle();
		},
		settle,
		view: () => held?.view,
		interactions,
		said,
		stack,
		close: () => ws.close(),
	};
}
