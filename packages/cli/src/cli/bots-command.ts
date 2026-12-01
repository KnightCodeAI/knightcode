// `knightcode bots …`: KnightCode Bots from the command line, headless. Sends work to one of your bots and waits for
// its answer, lists bots, reads a chat. Uses an API key from Settings, API & agents (`knightcode bots login`, or
// KNIGHTCODE_BOTS_KEY). Approvals stay with you in the app: work that waits on one says so and exits with code 3.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CONFIG_DIR_NAME } from "../config.ts";

export const DEFAULT_BOTS_URL = "https://bots.knightcode.dev";

const HELP = `Usage:
  knightcode bots login <key> [--url <address>]   Save an API key (Settings, API & agents)
  knightcode bots logout                          Forget the saved key
  knightcode bots list [--json]                   Your bots
  knightcode bots run <bot> <work…> [--wait [seconds]] [--json]
                                                  Give a bot work; --wait prints its answer (work "-" reads stdin)
  knightcode bots work [<id>] [--wait [seconds]] [--json]
                                                  One piece of work you sent, or the latest ones
  knightcode bots chat <bot> [--limit <n>] [--json]
                                                  The latest messages of a bot's chat

The key also comes from KNIGHTCODE_BOTS_KEY, the address from KNIGHTCODE_BOTS_URL.
Exit codes: 0 done, 1 error, 2 the bot did not take the work, 3 it waits on your answer in the app, 4 still working.`;

export interface BotsCommandIo {
	out(text: string): void;
	err(text: string): void;
	fetch: typeof fetch;
	env: Readonly<Record<string, string | undefined>>;
	/** Where the saved key lives. */
	file: string;
	readStdin(): Promise<string>;
}

type Work = {
	id: string;
	botId: string;
	status: "queued" | "working" | "waiting" | "done" | "failed";
	reply?: string;
	note?: string;
	progress: string[];
	chat: string;
};

class CommandError extends Error {}

const defaultIo = (): BotsCommandIo => ({
	out: (text) => process.stdout.write(`${text}\n`),
	err: (text) => process.stderr.write(`${text}\n`),
	fetch: globalThis.fetch,
	env: process.env,
	file: join(homedir(), CONFIG_DIR_NAME, "bots.json"),
	readStdin: async () => {
		const chunks: Buffer[] = [];
		for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
		return Buffer.concat(chunks).toString("utf8");
	},
});

/** Runs `knightcode bots …` (args after "bots"); the exit code. */
export async function runBotsCommand(args: string[], io: BotsCommandIo = defaultIo()): Promise<number> {
	try {
		return await dispatch(args, io);
	} catch (error) {
		io.err(
			error instanceof CommandError
				? error.message
				: `knightcode bots: ${error instanceof Error ? error.message : String(error)}`,
		);
		return 1;
	}
}

async function dispatch(args: string[], io: BotsCommandIo): Promise<number> {
	const [command, ...rest] = args;
	const flags = parseFlags(rest);
	switch (command) {
		case undefined:
		case "help":
		case "--help":
		case "-h":
			io.out(HELP);
			return 0;
		case "login": {
			const key = flags.positional[0];
			if (!key?.startsWith("kcb_"))
				throw new CommandError(
					"Give the key from Settings, API & agents: knightcode bots login kcb_… [--url <address>]",
				);
			const url = trimUrl(flags.values.url ?? io.env.KNIGHTCODE_BOTS_URL ?? DEFAULT_BOTS_URL);
			const { bots } = await call<{ bots: unknown[] }>(io, { url, key }, "GET", "/v1/bots");
			mkdirSync(dirname(io.file), { recursive: true });
			writeFileSync(io.file, JSON.stringify({ url, key }, null, 2), { mode: 0o600 });
			try {
				chmodSync(io.file, 0o600);
			} catch {
				// Windows keeps the file to the user's own profile.
			}
			io.out(`Signed in to ${url}. This key reaches ${bots.length} ${bots.length === 1 ? "bot" : "bots"}.`);
			return 0;
		}
		case "logout":
			if (existsSync(io.file)) rmSync(io.file);
			io.out("Forgot the saved key. Revoke it in Settings, API & agents if nothing else uses it.");
			return 0;
		case "list": {
			const { bots } = await call<{
				bots: { id: string; name: string; purpose: string; status: string; paused: boolean }[];
			}>(io, signIn(io), "GET", "/v1/bots");
			if (flags.json) io.out(JSON.stringify(bots, null, 2));
			else if (bots.length === 0) io.out("This key reaches no bots.");
			else
				for (const bot of bots)
					io.out(`${bot.name}  ${bot.paused ? "paused" : bot.status}${bot.purpose ? `  ${bot.purpose}` : ""}`);
			return 0;
		}
		case "chat": {
			const bot = flags.positional[0];
			if (!bot) throw new CommandError("Name the bot: knightcode bots chat <bot>");
			const limit = flags.values.limit ?? "20";
			const { messages } = await call<{ messages: { from: string; text: string; at: number }[] }>(
				io,
				signIn(io),
				"GET",
				`/v1/bots/${encodeURIComponent(bot)}/messages?limit=${encodeURIComponent(limit)}`,
			);
			if (flags.json) io.out(JSON.stringify(messages, null, 2));
			else for (const message of messages) io.out(`${message.from === "owner" ? "You" : bot}: ${message.text}\n`);
			return 0;
		}
		case "run": {
			const [bot, ...words] = flags.positional;
			if (!bot || words.length === 0)
				throw new CommandError('Name the bot and the work: knightcode bots run <bot> "<work>" [--wait]');
			const text = words.length === 1 && words[0] === "-" ? (await io.readStdin()).trim() : words.join(" ");
			if (!text) throw new CommandError("The work is empty.");
			const session = signIn(io);
			const wait = waitFlag(flags);
			const { work } = await call<{ work: Work }>(io, session, "POST", `/v1/bots/${encodeURIComponent(bot)}/work`, {
				text,
				...(wait !== undefined ? { wait: Math.min(wait, 120) } : {}),
			});
			return finish(io, session, work, wait, flags.json);
		}
		case "work": {
			const session = signIn(io);
			const id = flags.positional[0];
			if (!id) {
				const { work } = await call<{ work: Work[] }>(
					io,
					session,
					"GET",
					`/v1/work?limit=${encodeURIComponent(flags.values.limit ?? "10")}`,
				);
				if (flags.json) io.out(JSON.stringify(work, null, 2));
				else for (const one of work) io.out(`${one.id}  ${one.status}`);
				return 0;
			}
			const wait = waitFlag(flags);
			const { work } = await call<{ work: Work }>(
				io,
				session,
				"GET",
				`/v1/work/${encodeURIComponent(id)}${wait ? `?wait=${Math.min(wait, 120)}` : ""}`,
			);
			return finish(io, session, work, wait, flags.json);
		}
		default:
			throw new CommandError(`Unknown command "bots ${command}".\n\n${HELP}`);
	}
}

/** Waits (when asked) until the work is done, failed or waits on the owner, then prints it; the exit code. */
async function finish(
	io: BotsCommandIo,
	session: Session,
	first: Work,
	wait: number | undefined,
	json: boolean,
): Promise<number> {
	let work = first;
	let shown = 0;
	const deadline = wait === undefined ? 0 : wait === Infinity ? Infinity : Date.now() + wait * 1000;
	const showProgress = () => {
		if (json) return;
		for (const line of work.progress.slice(shown)) io.err(`… ${line}`);
		shown = work.progress.length;
	};
	showProgress();
	while (wait !== undefined && (work.status === "queued" || work.status === "working") && Date.now() < deadline) {
		const left = deadline === Infinity ? 120 : Math.ceil((deadline - Date.now()) / 1000);
		if (left <= 0) break;
		work = (
			await call<{ work: Work }>(
				io,
				session,
				"GET",
				`/v1/work/${encodeURIComponent(work.id)}?wait=${Math.min(left, 30)}`,
			)
		).work;
		showProgress();
	}
	if (json) io.out(JSON.stringify(work, null, 2));
	else if (work.status === "done") io.out(work.reply || "(The bot finished without words.)");
	else if (work.status === "waiting")
		io.err(`Waiting on you: ${work.note ?? "answer in the app"}\nThen: knightcode bots work ${work.id} --wait`);
	else if (work.status === "failed") io.err(`Not taken: ${work.note ?? "the bot could not take it"}`);
	else io.err(`Sent (${work.status}). Read the answer with: knightcode bots work ${work.id} --wait`);
	return work.status === "done"
		? 0
		: work.status === "failed"
			? 2
			: work.status === "waiting"
				? 3
				: wait === undefined
					? 0
					: 4;
}

type Session = { url: string; key: string };

/** The saved key, or the environment's. */
function signIn(io: BotsCommandIo): Session {
	const saved = existsSync(io.file) ? (JSON.parse(readFileSync(io.file, "utf8")) as Partial<Session>) : {};
	const key = io.env.KNIGHTCODE_BOTS_KEY?.trim() || saved.key;
	if (!key)
		throw new CommandError(
			"Not signed in. Make a key in KnightCode Bots, Settings, API & agents, then: knightcode bots login kcb_…",
		);
	return { key, url: trimUrl(io.env.KNIGHTCODE_BOTS_URL?.trim() || saved.url || DEFAULT_BOTS_URL) };
}

const trimUrl = (url: string) => url.replace(/\/+$/, "");

async function call<T>(io: BotsCommandIo, session: Session, method: string, path: string, body?: unknown): Promise<T> {
	let response: Response;
	try {
		response = await io.fetch(`${session.url}${path}`, {
			method,
			headers: { authorization: `Bearer ${session.key}`, ...(body ? { "content-type": "application/json" } : {}) },
			...(body ? { body: JSON.stringify(body) } : {}),
		});
	} catch (error) {
		throw new CommandError(`Could not reach ${session.url}: ${error instanceof Error ? error.message : String(error)}`);
	}
	const data = (await response.json().catch(() => ({}))) as { message?: string; error?: string };
	if (!response.ok)
		throw new CommandError(
			data.message ?? `${session.url} answered ${response.status}${data.error ? ` (${data.error})` : ""}`,
		);
	return data as T;
}

/** `--wait` alone waits until the work ends; `--wait 60` at most 60 seconds. Undefined: do not wait. */
function waitFlag(flags: Flags): number | undefined {
	if (!flags.wait) return undefined;
	const seconds = Number(flags.values.wait);
	return Number.isFinite(seconds) && seconds > 0 ? seconds : Infinity;
}

type Flags = { positional: string[]; values: Record<string, string>; json: boolean; wait: boolean };

function parseFlags(args: string[]): Flags {
	const flags: Flags = { positional: [], values: {}, json: false, wait: false };
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "--json") flags.json = true;
		else if (arg === "--wait") {
			flags.wait = true;
			if (/^\d+$/.test(args[index + 1] ?? "")) flags.values.wait = args[++index]!;
		} else if (arg === "--url" || arg === "--limit") {
			const value = args[++index];
			if (!value) throw new CommandError(`${arg} needs a value.`);
			flags.values[arg.slice(2)] = value;
		} else flags.positional.push(arg);
	}
	return flags;
}
