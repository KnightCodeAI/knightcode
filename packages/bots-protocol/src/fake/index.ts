// An in-memory KnightCode Bots backend that serves every route and frame, for UI work and tests.
import { matchRoute, type RouteName, type RouteRequest, type RouteResponse } from "../api.ts";
import { AVATAR_COLORS, AVATAR_SHAPES, type AvatarShape } from "../avatars.ts";
import { freeRoutineColor } from "../routine-colors.ts";
import {
	type Approval,
	type Bot,
	type Group,
	type Ticket,
	type CatalogEntry,
	checkName,
	type ConversationView,
	type Entry,
	type InboxItem,
	type LocalModelServer,
	type ModelRef,
	type Page,
	type Run,
	type Skill,
	type PinnedMessage,
	type SavedSteps,
	PINS_MAX,
	type SkillRevision,
} from "../entities.ts";
import type { WebSocketLike } from "../frames.ts";
import type { Recipe } from "../recipe.ts";
import { TEAM_FORMAT, TEAM_VERSION } from "../team.ts";
import { parse, ProtocolError } from "../validate.ts";
import { defaultSeed, type FakeSeed } from "./seed.ts";
import { FakeHub, type ThreadKey } from "./socket.ts";
import { type FakeClock, manualClock } from "./stream.ts";

export { defaultSeed, type FakeSeed, seedFrom } from "./seed.ts";
export { FAKE_EPOCH, type FakeClock, manualClock, realtimeClock, WORD_MS } from "./stream.ts";

export interface FakeBackend {
	/** The seed the backend started from; the live state is a copy. */
	readonly seed: FakeSeed;
	readonly state: FakeSeed;
	readonly clock: FakeClock;
	/** Serves every route in `ROUTES`, like the Worker. */
	fetch: typeof globalThis.fetch;
	connect(): WebSocketLike;
	/** How many times an approved action ran. */
	executed(approvalId: string): number;
}

/** A failed request: the status and the `error` code the client sees. */
class FakeHttpError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(status: number, code: string, message?: string) {
		super(message ?? code);
		this.status = status;
		this.code = code;
	}
}

type Handlers = { [N in RouteName]: (request: RouteRequest<N>) => RouteResponse<N> | Promise<RouteResponse<N>> };

const APP_EVENTS: Record<string, { id: string; name: string; description: string }[]> = {
	gmail: [
		{ id: "new_message", name: "New email", description: "A message arrives in the inbox" },
		{ id: "new_label", name: "Email labeled", description: "A label is added to a message" },
	],
	"google-calendar": [{ id: "event_starting", name: "Event starting", description: "An event starts in 10 minutes" }],
	hubspot: [{ id: "deal_stage", name: "Deal stage changed", description: "A deal moves to another stage" }],
};

const DEFAULT_REPLY = "On it. I'll work through this and report back here with what I find.";
const FEE_RATE = 0.029;
const FEE_FIXED = 0.3;
const CREDIT_MARKUP = 1.1;
/** Where a fake run points on its 1280x800 screen: [x, y, click]. */
const POINTER_PATH: [number, number, boolean][] = [
	[640, 400, false],
	[420, 120, true],
	[900, 520, true],
];

/**
 * A run asked to use its computer works it for a while first, as a real one does: each step's words, and where its
 * pointer goes (x, y, click) when the step points at something. Asked to sign in, it then hands the screen to the owner.
 */
const COMPUTER_TOUR: { label: string; at?: [number, number, boolean] }[] = [
	{ label: "Opening example.com" },
	{ label: "Reading the page" },
	{ label: "Clicking", at: [420, 120, true] },
	{ label: "Scrolling", at: [640, 520, false] },
	{ label: "Typing", at: [560, 300, true] },
	{ label: "Pressing Enter" },
	{ label: "Reading the page" },
	{ label: "Clicking", at: [900, 520, true] },
	{ label: "Looking at the page" },
];
const TOUR_STEP_MS = 1_600;
const WANTS_COMPUTER = /\b(browse|browser|computer|screen|website|sign in|log in)\b/i;
const WANTS_SIGN_IN = /\b(sign in|log in)\b/i;

/** The files of the fake GitHub repository's skill. */
const GITHUB_FILES: Record<string, string> = {
	"references/style.md": "# Release notes style\n\nOne line per change, past tense, no ticket numbers.\n",
	"scripts/collect.py":
		"import subprocess\n\nprint(subprocess.run(['gh', 'pr', 'list', '--state', 'merged'], capture_output=True, text=True).stdout)\n",
};

/** Builds a fake backend from a seed (the default world when omitted). */
export function createFakeBackend(seed: FakeSeed = defaultSeed(), options: { clock?: FakeClock } = {}): FakeBackend {
	const state: FakeSeed = structuredClone(seed);
	// A seeded bot that manages others is a Chief of Staff, as the Worker's dev seed marks it.
	for (const managerId of Object.keys(state.managed)) {
		const manager = state.bots.find((b) => b.id === managerId);
		if (manager) manager.manager = true;
	}
	const clock = options.clock ?? manualClock();
	const executions = new Map<string, number>();
	const enrollments = new Map<string, { provider: string; expiresAt: number }>();
	const pageHistory = new Map<string, Page[]>();
	let counter = 0;
	/** Pages shared by link: page id to token. */
	const shared = new Map<string, string>();
	const newId = (prefix: string) => `${prefix}-${++counter}`;
	const now = () => clock.now();
	/** Each skill's files: path to its content as sent. */
	const skillFiles = new Map<string, Map<string, { content: string; encoding?: "utf8" | "base64" }>>();
	/** Each bot chat's pinned messages, newest pin first. */
	const pins = new Map<string, PinnedMessage[]>();
	// Browser tasks each bot saved as steps: the fake seeds none.
	const savedSteps = new Map<string, SavedSteps[]>();
	/** Each skill's earlier versions, newest first. */
	const skillRevisions = new Map<string, SkillRevision[]>();
	const fileSize = (file: { content: string; encoding?: string }) =>
		file.encoding === "base64"
			? Math.floor((file.content.length * 3) / 4) - (file.content.match(/=+$/)?.[0].length ?? 0)
			: new TextEncoder().encode(file.content).length;
	/** Adds `files` to the skill's own and lists them on it, as the Worker does. */
	const withFiles = (
		skill: Skill,
		files: { path: string; content: string; encoding?: "utf8" | "base64" }[] = [],
	): Skill => {
		const own = skillFiles.get(skill.id) ?? new Map();
		for (const file of files) own.set(file.path, { content: file.content, encoding: file.encoding });
		skillFiles.set(skill.id, own);
		const list = [...own]
			.map(([path, file]) => ({ path, size: fileSize(file) }))
			.sort((a, b) => a.path.localeCompare(b.path));
		if (list.length) skill.files = list;
		else delete skill.files;
		skill.updatedAt = now();
		return skill;
	};

	// The hub gets its own copy: seed objects shared with `state` must change only through ops.
	const hub: FakeHub = new FakeHub(structuredClone(state.threads), {
		clock,
		accountId: state.account.id,
		replyFor: (botId) => state.replies[botId] ?? DEFAULT_REPLY,
		group: (groupId) => {
			const group = state.groups.find((g) => g.id === groupId);
			if (!group) return undefined;
			const names = Object.fromEntries(state.bots.map((b) => [b.id, b.name]));
			return { memberIds: group.memberIds, leadId: group.leadId, names };
		},
		onRunState: (botId, running, prompt) => {
			const bot = state.bots.find((b) => b.id === botId);
			if (!bot) return;
			bot.status = running ? "working" : "idle";
			bot.lastActivityAt = now();
			hub.emit({ kind: "bot", bot });
			const tour = state.computer.status === "awake" && WANTS_COMPUTER.test(prompt);
			// A run on an awake computer points and clicks around its screen, so the preview draws the bot's pointer.
			if (running && state.computer.status === "awake" && !tour)
				POINTER_PATH.forEach(([x, y, click], index) =>
					clock.setTimeout(() => hub.emit({ kind: "cursor", botId, x, y, click }), 300 + index * 700),
				);
			if (running && tour)
				COMPUTER_TOUR.forEach((step, index) =>
					clock.setTimeout(
						() => {
							if (bot.status !== "working") return;
							hub.emit({ kind: "screen-step", botId, label: step.label });
							if (step.at) {
								const [x, y, click] = step.at;
								hub.emit({ kind: "cursor", botId, x, y, click });
							}
						},
						200 + index * TOUR_STEP_MS,
					),
				);
			// Asked to sign in, it reaches the sign-in page and hands its screen to the owner.
			if (!running && tour && WANTS_SIGN_IN.test(prompt)) {
				const reason = "Sign in to example.com";
				const entryId = hub.postCard(botId, { type: "takeover", reason, state: "requested" });
				const item: InboxItem = {
					id: `in-${entryId}-${botId}`,
					kind: "takeover",
					botId,
					title: reason,
					entryId,
					createdAt: now(),
					pinned: false,
					done: false,
					read: false,
				};
				state.inbox.push(item);
				hub.emit({ kind: "inbox", item });
				changed(Object.assign(bot, { needsYou: true }));
			}
		},
		computerTime: (_botId, prompt) =>
			state.computer.status === "awake" && WANTS_COMPUTER.test(prompt) ? COMPUTER_TOUR.length * TOUR_STEP_MS : 0,
		onAnswered: (entryId) => {
			// A takeover answered hands the screen it asked for back to the bot, as the real one does.
			for (const item of state.inbox)
				if (item.entryId === entryId && item.kind === "takeover") {
					const screens = state.computer.screens.filter((s) => s.botId !== item.botId);
					state.computer.screens = [...screens, { botId: item.botId, controller: "bot" }];
					hub.emit({ kind: "computer", state: state.computer });
				}
			settleInbox((item) => item.entryId === entryId);
		},
	});
	// The hub owns thread views from here on; `state.threads` would go stale.
	const threadView = (key: ThreadKey) => hub.view(key);

	const find = <T extends { id: string }>(list: T[], id: string, what: string): T => {
		const item = list.find((entry) => entry.id === id);
		if (!item) throw new FakeHttpError(404, "not_found", `no ${what} ${id}`);
		return item;
	};
	const bot = (id: string) => find(state.bots, id, "bot");
	const changed = (b: Bot) => {
		hub.emit({ kind: "bot", bot: b });
		return b;
	};

	/** Marks matching inbox items done, and clears needs-you on bots with nothing left to answer. */
	function settleInbox(match: (item: InboxItem) => boolean): void {
		for (const item of state.inbox.filter(match)) {
			item.done = true;
			item.read = true;
			hub.emit({ kind: "inbox", item });
			const waiting = state.inbox.some(
				(other) =>
					other.botId === item.botId && !other.done && (other.kind === "approval" || other.kind === "question"),
			);
			const owner = state.bots.find((b) => b.id === item.botId);
			if (owner && owner.needsYou && !waiting) changed(Object.assign(owner, { needsYou: false }));
		}
	}

	let backupModels: ModelRef[] = [];
	let computerModel: ModelRef | undefined;
	/** When the routines calendar feed was made; undefined while it is off. */
	let feed: number | undefined;
	let localServers: LocalModelServer[] = [];
	const localModels = () => ({ servers: localServers, desktopOnline: true });
	let codingModel: { provider: string; modelId: string; thinking?: string } | undefined;
	const codingSettings = () => ({
		...(codingModel ? { model: codingModel } : {}),
		signedIn: ["anthropic"],
		installUrl: "https://github.com/apps/knightcode-bots/installations/new",
		githubLinked: true,
		installations: [
			{
				id: "1",
				account: "ada-test",
				organization: false,
				repositories: "selected" as const,
				manageUrl: "https://github.com/settings/installations/1",
			},
		],
	});
	function slug(name: string, taken: (candidate: string) => boolean): string {
		const base =
			name
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-|-$/g, "") || "bot";
		let candidate = base;
		for (let n = 2; taken(candidate); n++) candidate = `${base}-${n}`;
		return candidate;
	}

	/** The model a request named, else the user's chosen default; the fake never picks one itself. */
	function chosenModel(model: Bot["model"] | undefined): Bot["model"] {
		const chosen = model ?? state.account.defaultModel;
		if (!chosen) throw new FakeHttpError(400, "model_required", "choose a model for this bot");
		return chosen;
	}

	function makeBot(fields: Partial<Bot> & Pick<Bot, "name" | "model">): Bot {
		const id = slug(fields.name, (candidate) => state.bots.some((b) => b.id === candidate));
		const shape: AvatarShape = AVATAR_SHAPES[state.bots.length % AVATAR_SHAPES.length]!;
		const created: Bot = {
			id,
			purpose: "",
			instructions: "",
			instructionsVersion: 1,
			avatar: { shape, color: "blue" },
			approvals: "default",
			computerAccess: true,
			notify: "input",
			// Preparation and skill suggestions are on, and every connected app is the bot's, as on the server.
			preparation: true,
			suggestSkills: true,
			finishCheck: true,
			showTools: false,
			appIds: state.catalog.filter((entry) => entry.connection?.status === "connected").map((entry) => entry.id),
			status: "idle",
			pinned: false,
			archived: false,
			unread: 0,
			needsYou: false,
			createdAt: now(),
			...fields,
		};
		state.bots.push(created);
		// The address comes from the name only when it is valid and free; otherwise the user picks one.
		const local = slug(created.name, () => false);
		const address = `${local}.${state.account.handle ?? "you"}@bots.knightcode.dev`;
		if (!created.email && checkName(local) === "ok" && !state.channels.addresses.some((a) => a.address === address)) {
			created.email = address;
			state.channels.addresses.push({ botId: id, address });
		}
		state.instructionVersions[id] = [
			{ version: 1, text: created.instructions, createdAt: now(), author: { kind: "user" } },
		];
		return changed(created);
	}

	function updateBot(id: string, patch: Partial<Bot>): Bot {
		const target = bot(id);
		const fields = defined(patch);
		if (fields.instructions !== undefined && fields.instructions !== target.instructions) {
			target.instructionsVersion += 1;
			(state.instructionVersions[id] ??= []).push({
				version: target.instructionsVersion,
				text: fields.instructions,
				createdAt: now(),
				author: { kind: "user" },
			});
		}
		return changed(Object.assign(target, fields));
	}

	function startRun(botId: string, title: string, routineId?: string): Run {
		const run: Run = {
			id: newId("run"),
			botId,
			routineId,
			title,
			startedBy: routineId ? "routine" : "user",
			status: "running",
			startedAt: now(),
		};
		state.runs.unshift(run);
		clock.setTimeout(() => {
			if (run.status !== "running") return;
			run.status = "succeeded";
			run.endedAt = now();
		}, 1_500);
		return run;
	}

	const message = (entry: Entry) => (entry.kind === "message" ? entry : undefined);

	const handlers: Handlers = {
		// Account, session, onboarding, search
		getAccount: () => state.account,
		updateAccount: (request) => Object.assign(state.account, defined(request)),
		claimHandle: ({ handle }) => {
			const result = checkName(handle);
			if (result !== "ok") return { result };
			state.account.handle = handle;
			return { result: "ok" };
		},
		listSignInMethods: () => state.signIn,
		beginPasskey: () => ({ options: { challenge: "fake-challenge" } }),
		addPasskey: ({ name }) => {
			const passkey = { id: newId("pk"), name, createdAt: now() };
			state.signIn.passkeys.push(passkey);
			return passkey;
		},
		deletePasskey: ({ id }) => {
			state.signIn.passkeys = state.signIn.passkeys.filter((p) => p.id !== id);
			return { ok: true };
		},
		listDevices: () => ({ devices: state.devices }),
		signOutDevice: ({ id }) => {
			state.devices = state.devices.filter((device) => device.current || device.id !== id);
			return { ok: true };
		},
		signOutOtherDevices: () => {
			const signedOut = state.devices.filter((device) => !device.current).length;
			state.devices = state.devices.filter((device) => device.current);
			return { signedOut };
		},
		listAppAccounts: ({ appId }) => ({ accounts: state.catalog.find((entry) => entry.id === appId)?.accounts ?? [] }),
		addAppAccount: ({ appId, label }) => {
			const entry = state.catalog.find((one) => one.id === appId);
			if (entry?.connection?.status === "connected")
				entry.accounts = [
					...(entry.accounts ?? [{ id: newId("acct"), label: "Main", main: true, status: "connected" as const }]),
					{ id: newId("acct"), label, main: false, status: "connected" as const },
				];
			return {};
		},
		renameAppAccount: ({ appId, id, label }) => {
			const account = state.catalog.find((one) => one.id === appId)?.accounts?.find((one) => one.id === id);
			if (account) account.label = label;
			return { ok: true };
		},
		removeAppAccount: ({ appId, id }) => {
			const entry = state.catalog.find((one) => one.id === appId);
			if (entry?.accounts) entry.accounts = entry.accounts.filter((one) => one.main || one.id !== id);
			return { ok: true };
		},
		createChatAppCode: () => ({ code: "K7Q2M9PX", expiresAt: now() + 600_000 }),
		connectIMessage: ({ url }) => {
			state.channels.imessage = { url };
			return { webhookUrl: `https://bots.example/hooks/imessage/acct/secret` };
		},
		disconnectIMessage: () => {
			delete state.channels.imessage;
			return { ok: true };
		},
		getTeamLink: () => ({}),
		shareTeamLink: ({ groupId }) => ({ url: `https://bots.example/t/${groupId}`, replaced: 0 }),
		stopTeamLink: () => ({ ok: true }),
		readTeamLink: () => {
			throw new FakeHttpError(404, "not_found", "No team is shared at that link.");
		},
		listApiKeys: () => ({ keys: state.apiKeys }),
		createApiKey: ({ name, scope, outside, bots }) => {
			const key = `kcb_${newId("fake")}${"x".repeat(30)}`;
			const apiKey = {
				id: newId("key"),
				name,
				hint: key.slice(-4),
				scope,
				outside: outside === true,
				...(bots?.length ? { bots } : {}),
				createdAt: now(),
			};
			state.apiKeys = [apiKey, ...state.apiKeys];
			return { key, apiKey };
		},
		revokeApiKey: ({ id }) => {
			state.apiKeys = state.apiKeys.filter((key) => key.id !== id);
			return { ok: true };
		},
		listApiTasks: () => ({ tasks: state.apiTasks }),
		exportAccount: () => ({ fileId: newId("export") }),
		deleteAccount: ({ confirm }) => {
			if (confirm !== state.account.handle)
				throw new FakeHttpError(400, "confirm_mismatch", "type your handle to confirm");
			return { ok: true };
		},
		issueTicket: () => ({ ticket: newId("ticket"), expiresAt: now() + 60_000 }),
		getOnboarding: () => state.onboarding,
		getCatchUp: () => ({ catchUp: state.catchUp }),
		search: ({ q }) => {
			const needle = q.toLowerCase();
			const hits: RouteResponse<"search">["hits"] = [];
			for (const b of state.bots)
				if (b.name.toLowerCase().includes(needle))
					hits.push({ kind: "bot", id: b.id, botId: b.id, title: b.name, snippet: b.purpose });
			for (const g of state.groups)
				if (g.name.toLowerCase().includes(needle)) hits.push({ kind: "group", id: g.id, groupId: g.id, title: g.name });
			for (const b of state.bots)
				for (const entry of threadView(`bot:${b.id}`).entries) {
					const m = message(entry);
					if (m?.text.toLowerCase().includes(needle))
						hits.push({ kind: "message", id: m.id, botId: b.id, title: b.name, snippet: m.text.slice(0, 140) });
				}
			for (const p of state.pages)
				if (p.title.toLowerCase().includes(needle)) hits.push({ kind: "page", id: p.id, title: p.title });
			for (const s of state.skills)
				if (s.name.toLowerCase().includes(needle))
					hits.push({ kind: "skill", id: s.id, title: s.name, snippet: s.description });
			return { hits };
		},
		// A throwaway public key: the fake never sends a push.
		getPushKey: () => ({
			publicKey: "BCcCyt1dE9dYZ5vxCiAFE9CZtZHUCyyee0do-9pNsoPa4ZmdpJCiNvHP3ktP323tej7-mj4K-UPGysK7LgP6-zM",
		}),
		subscribePush: () => ({ ok: true }),
		unsubscribePush: () => ({ ok: true }),

		// Model providers and models
		listProviders: () => ({ providers: state.providers }),
		connectProvider: ({ provider }) => {
			const live = state.providers.find((p) => p.provider === provider);
			if (!live) throw new FakeHttpError(404, "not_found", `no provider ${provider}`);
			live.status = "connected";
			return live;
		},
		beginEnrollment: ({ provider }) => {
			if (!state.providers.some((p) => p.provider === provider))
				throw new FakeHttpError(404, "not_found", `no provider ${provider}`);
			const token = newId("enroll");
			const expiresAt = now() + 10 * 60_000;
			enrollments.set(token, { provider, expiresAt });
			return { token, expiresAt };
		},
		completeEnrollment: ({ provider, token }) => {
			const enrollment = enrollments.get(token);
			// Single use: the token is gone whether or not it was still valid.
			enrollments.delete(token);
			if (!enrollment || enrollment.provider !== provider || now() > enrollment.expiresAt)
				throw new FakeHttpError(410, "enrollment_expired", "start connecting again");
			const live = state.providers.find((p) => p.provider === provider)!;
			live.status = "connected";
			return live;
		},
		beginSignIn: ({ provider }) => {
			const live = state.providers.find((p) => p.provider === provider);
			if (!live) throw new FakeHttpError(404, "not_found", `no provider ${provider}`);
			live.status = "connected";
			return { status: "connected" as const };
		},
		readSignIn: () => ({ status: "idle" as const }),
		answerSignIn: () => ({ status: "idle" as const }),
		cancelSignIn: () => ({ ok: true }),
		disconnectProvider: ({ provider }) => {
			const live = state.providers.find((p) => p.provider === provider);
			if (live) live.status = "available";
			return { ok: true };
		},
		listModels: () => ({ models: state.models }),

		// Bots and the sidebar
		listBots: ({ archived }) => ({
			bots: state.bots.filter((b) => b.archived === (archived ?? false)),
			groups: state.groups.map((g) => {
				const last = threadView(`group:${g.id}`).entries.findLast((e) => e.kind === "message" && !e.streaming);
				return last?.kind === "message" ? { ...g, preview: last.text } : g;
			}),
			sections: state.sections,
			pins: state.pins ?? [],
		}),
		createBot: ({ templateId, ...fields }) => {
			const template = templateId ? state.templates.find((t) => t.id === templateId) : undefined;
			const created = makeBot({
				...(template
					? {
							purpose: template.description,
							instructions: template.instructions,
							avatar: template.avatar,
							appIds: template.connectors,
							...(template.starters?.length ? { starters: template.starters } : {}),
							...(template.manager ? { manager: true } : {}),
						}
					: {}),
				...defined(fields),
				name: fields.name,
				model: chosenModel(fields.model),
			});
			// A template's routines arrive paused, with no trigger until the user adds one.
			for (const routine of template?.routines ?? [])
				state.routines.push({
					id: newId("rt"),
					botId: created.id,
					name: routine.name,
					prompt: routine.prompt,
					triggers: [],
					grant: { actions: [], targets: [], limits: {} },
					active: false,
				});
			return created;
		},
		getBot: ({ botId }) => bot(botId),
		updateBot: ({ botId, ...patch }) => updateBot(botId, patch),
		duplicateBot: ({ botId }) => {
			const { id: _id, email: _email, manager: _manager, ...source } = bot(botId);
			return makeBot({
				...structuredClone(source),
				name: `${source.name} copy`,
				unread: 0,
				needsYou: false,
				pinned: false,
			});
		},
		stopCodingRun: ({ botId, runId }) => {
			bot(botId);
			hub.patchCards(
				(entry) => entry.kind === "card" && entry.card.type === "coding" && entry.card.runId === runId,
				(index) => [
					["s", ["entries", index, "card", "state"], "stopped"],
					["s", ["entries", index, "card", "finishedAt"], now()],
				],
			);
			return { ok: true };
		},
		clearConversation: ({ botId }) => {
			bot(botId);
			hub.commit(`bot:${botId}`, [["s", ["entries"], []]]);
			pins.delete(botId);
			return { ok: true };
		},
		listPins: ({ botId }) => ({ pins: pins.get(bot(botId).id) ?? [] }),
		listSavedSteps: ({ botId }) => ({ savedSteps: savedSteps.get(bot(botId).id) ?? [] }),
		pointOnScreen: ({ botId, x }) => {
			bot(botId);
			return x > 0.5
				? { reason: "That spot is not on the page in the bot's browser." }
				: {
						url: "https://shop.example/checkout",
						title: "Checkout",
						element: { ref: "7", role: "button", name: "Pay now", selector: "#pay", text: "Pay now" },
					};
		},
		stopTabRecording: ({ botId }) => {
			bot(botId);
			return { ok: true };
		},
		deleteSavedSteps: ({ botId, id }) => {
			savedSteps.set(
				bot(botId).id,
				(savedSteps.get(botId) ?? []).filter((item) => item.id !== id),
			);
			return { ok: true };
		},
		pinMessage: ({ botId, ...pin }) => {
			const list = [
				{ ...pin, pinnedAt: now() },
				...(pins.get(bot(botId).id) ?? []).filter((entry) => entry.entryId !== pin.entryId),
			].slice(0, PINS_MAX);
			pins.set(botId, list);
			return { pins: list };
		},
		unpinMessage: ({ botId, entryId }) => {
			const list = (pins.get(bot(botId).id) ?? []).filter((entry) => entry.entryId !== entryId);
			pins.set(botId, list);
			return { pins: list };
		},
		archiveBot: ({ botId }) => updateBot(botId, { archived: true, pinned: false }),
		restoreBot: ({ botId }) => updateBot(botId, { archived: false }),
		markUnread: ({ botId, unread }) => updateBot(botId, { unread: unread ? Math.max(1, bot(botId).unread) : 0 }),
		setPins: ({ itemIds }) => {
			state.pins = itemIds;
			return { itemIds };
		},
		setSections: ({ sections }) => {
			state.sections = sections;
			return { sections };
		},
		listInstructionVersions: ({ botId }) => ({ versions: state.instructionVersions[bot(botId).id] ?? [] }),
		restoreInstructions: ({ botId, version }) => {
			const found = (state.instructionVersions[botId] ?? []).find((v) => v.version === version);
			if (!found) throw new FakeHttpError(404, "not_found", `no version ${version}`);
			return updateBot(botId, { instructions: found.text });
		},
		setBotApps: ({ botId, appIds }) => updateBot(botId, { appIds }),
		claimBotAddress: ({ botId, local }) => {
			const result = checkName(local);
			if (result !== "ok") return { result };
			const address = `${local}.${state.account.handle ?? "you"}@bots.knightcode.dev`;
			if (state.bots.some((b) => b.id !== botId && b.email === address)) return { result: "taken" };
			updateBot(botId, { email: address });
			state.channels.addresses = state.channels.addresses.filter((a) => a.botId !== botId).concat({ botId, address });
			return { result: "ok", address };
		},
		listTemplates: () => ({ templates: state.templates }),
		exportBot: ({ botId }) => {
			const source = bot(botId);
			return {
				profile: {
					name: source.name,
					description: source.instructions,
					avatarColor: source.avatar.color,
					avatarShape: source.avatar.shape,
				},
				memory: (state.notes[botId] ?? []).map((n) => ({
					kind: "profile" as const,
					content: `${n.description}: ${n.body}`,
				})),
				skills: state.skills
					.filter((s) => s.botId === botId)
					.map((s) => ({ name: s.name, description: s.description, content: s.content })),
				routines: state.routines
					.filter((r) => r.botId === botId)
					.map((r) => ({ name: r.name, slug: slug(r.name, () => false), description: r.name, content: r.prompt })),
				plugins: source.appIds.map((appId) => ({
					name: state.catalog.find((e) => e.id === appId)?.name ?? appId,
					pluginId: appId,
				})),
			};
		},
		// A team file of the group's bots and the group, built from each bot's own export (the fake keeps no secrets).
		exportTeam: ({ groupId }) => {
			const group = find(state.groups, groupId, "group");
			return {
				team: {
					format: TEAM_FORMAT,
					version: TEAM_VERSION,
					name: group.name,
					bots: group.memberIds.map((id) => ({
						key: id,
						purpose: bot(id).purpose,
						recipe: { ...(handlers.exportBot({ botId: id }) as Recipe), memory: [] },
					})),
					groups: [{ name: group.name, members: group.memberIds, lead: group.leadId }],
				},
				replaced: 0,
			};
		},
		importTeam: ({ team, bots, model }) => {
			const made = new Map<string, Bot>();
			const unmatched: string[] = [];
			for (const [index, entry] of team.bots.entries()) {
				if (!bots.includes(index)) continue;
				const all = (list: readonly unknown[]) => list.map((_, i) => i);
				const { bot: created, unmatchedPlugins } = handlers.importRecipe({
					recipe: entry.recipe,
					origin: "other",
					memory: [],
					sharedMemory: [],
					skills: all(entry.recipe.skills),
					routines: all(entry.recipe.routines),
					plugins: all(entry.recipe.plugins),
					runSetup: false,
					...(model ? { model } : {}),
				}) as { bot: Bot; unmatchedPlugins: string[] };
				unmatched.push(...unmatchedPlugins);
				made.set(entry.key, created);
			}
			const groups = team.groups.flatMap((group) =>
				group.members.every((key) => made.has(key))
					? [
							handlers.createGroup({
								name: group.name,
								memberIds: group.members.map((key) => made.get(key)!.id),
								leadId: made.get(group.lead)!.id,
							}) as Group,
						]
					: [],
			);
			return { bots: [...made.values()], groups, unmatchedPlugins: unmatched };
		},
		// The board, in memory: tickets oldest first, numbered T-1, T-2...
		getBoard: () => ({ tickets: (state.board ??= []), dispatch: (state.boardDispatch ??= []) }),
		setBoardDispatch: ({ botIds }) => {
			state.boardDispatch = botIds;
			hub.emit({ kind: "board" });
			return { ok: true };
		},
		createTicket: ({ title, description, assigneeBotId }) => {
			const ticket: Ticket = {
				id: newId("tk"),
				ref: `T-${(state.board ??= []).length + 1}`,
				title,
				description: description ?? "",
				status: "todo",
				...(assigneeBotId ? { assigneeBotId } : {}),
				createdBy: { kind: "owner" },
				comments: [],
				createdAt: now(),
				updatedAt: now(),
			};
			(state.board ??= []).push(ticket);
			hub.emit({ kind: "board" });
			return ticket;
		},
		updateTicket: ({ id, assigneeBotId, ...patch }) => {
			const ticket = find((state.board ??= []), id, "ticket");
			Object.assign(ticket, defined(patch), { updatedAt: now() });
			if (assigneeBotId === null) delete ticket.assigneeBotId;
			else if (assigneeBotId !== undefined) ticket.assigneeBotId = assigneeBotId;
			hub.emit({ kind: "board" });
			return ticket;
		},
		commentTicket: ({ id, text }) => {
			const ticket = find((state.board ??= []), id, "ticket");
			ticket.comments.push({ author: { kind: "owner" }, text, at: now() });
			hub.emit({ kind: "board" });
			return ticket;
		},
		deleteTicket: ({ id }) => {
			state.board = (state.board ?? []).filter((ticket) => ticket.id !== id);
			hub.emit({ kind: "board" });
			return { ok: true };
		},
		// The fake keeps no action history to replay.
		replayApprovalRule: () => ({ checked: 0, total: 0, changed: [] }),
		importRecipe: (request) => {
			const { recipe } = request;
			const shape = AVATAR_SHAPES.find((s) => s === recipe.profile.avatarShape);
			const created = makeBot({
				name: recipe.profile.name,
				model: chosenModel(request.model),
				instructions: recipe.profile.description,
				// Recipes carry any CSS colour; only a palette name survives, otherwise the default blue.
				...(shape
					? { avatar: { shape, color: AVATAR_COLORS.find((c) => c === recipe.profile.avatarColor) ?? "blue" } }
					: {}),
			});
			const ticked = <T>(list: T[], indexes: number[]) => list.filter((_, index) => indexes.includes(index));
			// Another person's memory never reaches shared memory.
			const shared = request.origin === "self" ? request.sharedMemory : [];
			for (const [index, item] of recipe.memory.entries()) {
				if (!request.memory.includes(index) && !shared.includes(index)) continue;
				const note = {
					name: `imported-${index + 1}`,
					description: item.content.slice(0, 60),
					type: "fact" as const,
					body: item.content,
					updatedAt: now(),
					shared: shared.includes(index),
					outside: request.origin === "other",
				};
				if (note.shared) state.sharedMemory.notes.push(note);
				else (state.notes[created.id] ??= []).push(note);
			}
			for (const { files, ...skill } of ticked(recipe.skills, request.skills))
				state.skills.push(withFiles({ id: newId("sk"), ...skill, scope: "user", updatedAt: now() }, files));
			for (const routine of ticked(recipe.routines, request.routines))
				state.routines.push({
					id: newId("rt"),
					botId: created.id,
					name: routine.name,
					prompt: routine.content,
					triggers: [],
					grant: { actions: [], targets: [], limits: {} },
					active: false,
					note: routine.description,
				});
			const catalogIds = new Set(state.catalog.map((e) => e.id));
			const plugins = ticked(recipe.plugins, request.plugins);
			const matched = plugins.map((p) =>
				catalogIds.has(p.pluginId)
					? p.pluginId
					: state.catalog.find((e) => e.name.toLowerCase() === p.name.toLowerCase())?.id,
			);
			updateBot(created.id, { appIds: matched.filter((id): id is string => id !== undefined) });
			if (recipe.gettingStarted) {
				if (request.runSetup) startRun(created.id, `Setup: ${recipe.gettingStarted.skill}`);
				hub.commit(`bot:${created.id}`, [
					[
						"p",
						["entries"],
						0,
						0,
						[
							{
								kind: "card",
								id: newId("card"),
								createdAt: now(),
								card: { type: "run-setup", skill: recipe.gettingStarted.skill },
							},
						],
					],
				]);
			}
			return {
				bot: bot(created.id),
				unmatchedPlugins: plugins.filter((_, index) => matched[index] === undefined).map((p) => p.name),
			};
		},
		listManagedBots: ({ botId }) => ({ bots: (state.managed[botId] ?? []).map(bot) }),
		setManagedBots: ({ botId, botIds }) => {
			state.managed[botId] = botIds;
			for (const id of botIds) updateBot(id, { managedBy: botId });
			return { bots: botIds.map(bot) };
		},

		// Conversations, files, approvals
		getHistory: ({ botId, before, limit }) => history(`bot:${bot(botId).id}`, before, limit),
		getGroupHistory: ({ groupId, before, limit }) =>
			history(`group:${find(state.groups, groupId, "group").id}`, before, limit),
		react: ({ botId, entryId, emoji }) => react(`bot:${bot(botId).id}`, entryId, emoji),
		reactInGroup: ({ groupId, entryId, emoji }) =>
			react(`group:${find(state.groups, groupId, "group").id}`, entryId, emoji),
		getExchange: ({ botId, entryId }) => {
			const entries = threadView(`bot:${bot(botId).id}`).entries;
			const row = entries.find((e) => e.id === entryId);
			if (row?.kind !== "bot-message") throw new FakeHttpError(404, "not_found", `no bot message ${entryId}`);
			// Every message between the two bots, oldest first.
			const messages = entries.flatMap((e) =>
				e.kind === "bot-message" && e.peerBotId === row.peerBotId
					? [
							{
								from: e.direction === "to" ? botId : e.peerBotId,
								intent: e.intent,
								text: e.text,
								createdAt: e.createdAt,
							},
						]
					: [],
			);
			return { peerBotId: row.peerBotId, messages };
		},
		getPanelUrl: ({ botId, entryId }) => {
			const panel = threadView(`bot:${bot(botId).id}`).entries.find((e) => e.id === entryId);
			if (panel?.kind !== "card" || panel.card.type !== "app-panel")
				throw new FakeHttpError(404, "not_found", `no app panel ${entryId}`);
			return { url: `https://sandbox-fake.invalid/panel/${panel.card.resource}` };
		},
		appAction: ({ botId, entryId }) => {
			const panel = threadView(`bot:${bot(botId).id}`).entries.find((e) => e.id === entryId);
			if (panel?.kind !== "card" || panel.card.type !== "app-panel")
				throw new FakeHttpError(404, "not_found", `no app panel ${entryId}`);
			// App actions take the same approval path as the model's own actions.
			const approval: Approval = {
				id: newId("appr"),
				botId,
				digest: `sha256:${newId("d")}`,
				action: { tool: `${panel.card.appId}.action`, title: `Run an action from ${panel.card.title}` },
				expiresAt: now() + 3_600_000,
				state: "pending",
			};
			state.approvals.push(approval);
			return { approval };
		},
		discardSkillDraft: ({ entryId }) => {
			hub.patchCards(
				(e) => e.id === entryId && e.kind === "card" && e.card.type === "skill-draft",
				(index) => [["s", ["entries", index, "card", "state"], "discarded"]],
			);
			return { ok: true };
		},
		answerSecretRequest: ({ botId, entryId, value, once, savedId, myself }) => {
			const card = threadView(`bot:${bot(botId).id}`).entries.find((e) => e.id === entryId);
			if (card?.kind !== "card" || card.card.type !== "secret-request")
				throw new FakeHttpError(404, "not_found", `no secret request ${entryId}`);
			const { name, origin, kind } = card.card;
			const chosen = savedId ? card.card.saved?.find((login) => login.id === savedId) : undefined;
			const answered = myself
				? "myself"
				: chosen
					? "chosen"
					: !value
						? "dismissed"
						: once || kind === "code"
							? "once"
							: "saved";
			hub.patchCards(
				(e) => e.id === entryId,
				(index) => [
					["s", ["entries", index, "card", "state"], answered],
					...(chosen ? ([["s", ["entries", index, "card", "chose"], chosen.name]] as const) : []),
				],
			);
			// The value is discarded here; the real backend seals it and never returns it.
			if (answered === "saved")
				state.vault.push({ id: newId("v"), kind: kind === "code" ? "login" : kind, name, origin, createdAt: now() });
			return { ok: true };
		},
		getPreparationSettings: () => ({ settings: state.preparation, spentUsd: 0.42 }),
		updatePreparationSettings: (patch) => Object.assign(state.preparation, defined(patch)),
		listPrepared: ({ botId }) => ({
			items: state.prepared.filter((item) => item.botId === botId),
			coverage: bot(botId).appIds.map((appId) => ({
				sourceId: `apps:${appId}`,
				label: appId,
				status: "ready" as const,
			})),
		}),
		getPrepared: ({ id }) => find(state.prepared, id, "prepared work"),
		controlPrepared: ({ id, action, minutes }) => {
			const item = find(state.prepared, id, "prepared work");
			if (action === "dismiss") item.state = "dismissed";
			else if (action === "handled") item.state = "resolved";
			else if (action === "snooze") item.snoozedUntil = new Date(now() + (minutes ?? 60) * 60_000).toISOString();
			else item.feedback = action;
			item.updatedAt = new Date(now()).toISOString();
			if (item.state === "dismissed" || item.state === "resolved") {
				const state = item.state;
				hub.patchCards(
					(e) => e.kind === "card" && e.card.type === "nudge" && e.card.matterId === id,
					(index) => [["s", ["entries", index, "card", "state"], state]],
				);
				settleInbox(
					(entry) => entry.kind === "nudge" && entry.entryId !== undefined && cardEntry(entry.entryId)?.matterId === id,
				);
			}
			return item;
		},
		undoSettingsChange: ({ botId, entryId }) => {
			hub.patchCards(
				(e) => e.id === entryId && e.kind === "card" && e.card.type === "settings-change",
				(index) => [["s", ["entries", index, "card", "undone"], true]],
			);
			return bot(botId);
		},
		saveSkillDraft: ({ botId, entryId, ...draft }) => {
			const skill: Skill = { id: newId("sk"), ...draft, scope: "bot", botId, updatedAt: now() };
			state.skills.push(skill);
			hub.patchCards(
				(e) => e.id === entryId && e.kind === "card" && e.card.type === "skill-draft",
				(index) => [["s", ["entries", index, "card", "state"], "saved"]],
			);
			return skill;
		},
		linkPreview: ({ url }) => {
			const host = safeHost(url);
			return { title: host ?? url, site: host, description: `A page on ${host ?? "the web"}` };
		},
		uploadFile: ({ data, ...meta }) => {
			const file = { id: newId("file"), ...meta, size: Math.floor((data.length * 3) / 4), createdAt: now() };
			state.files.push(file);
			return file;
		},
		listFiles: ({ botId, kind }) => ({
			files: state.files.filter(
				(f) => (botId === undefined || f.botId === botId) && (kind === undefined || f.kind === kind),
			),
		}),
		getFile: ({ id }) => ({ file: find(state.files, id, "file"), url: `/__fake/files/${encodeURIComponent(id)}` }),
		deleteFile: ({ id }) => {
			state.files = state.files.filter((f) => f.id !== id);
			return { ok: true };
		},
		pinFile: ({ id, pinned }) => {
			const file = find(state.files, id, "file");
			if (pinned) file.pinned = true;
			else delete file.pinned;
			return file;
		},
		listApprovals: ({ botId }) => {
			expireDue();
			return { approvals: state.approvals.filter((a) => botId === undefined || a.botId === botId) };
		},
		answerApproval: ({ id, decision }) => {
			const approval = find(state.approvals, id, "approval");
			expireDue();
			// Checked and consumed in one synchronous step, so two answers cannot both run the action.
			if (approval.state !== "pending") return { result: approval.state === "expired" ? "expired" : "used", approval };
			if (decision !== "deny") executions.set(id, (executions.get(id) ?? 0) + 1);
			// As the server: narrowed to this bot and the action's target, and never for a card nothing would lift.
			if (decision === "always" && !["always", "list", "tell", "spend"].includes(approval.why?.kind ?? ""))
				state.approvalSettings.allow.push({
					id: newId("rule"),
					kind: "tool",
					value: approval.action.tool,
					...(approval.action.target ? { target: approval.action.target } : {}),
					botId: approval.botId,
				});
			settleApproval(approval, decision === "deny" ? "denied" : "allowed");
			return { result: "ok", approval };
		},

		exportChallenge: () => ({}),
		pauseBot: ({ botId }) => Object.assign(bot(botId), { paused: true }),
		resumeBot: ({ botId }) => {
			const found = bot(botId);
			delete found.paused;
			return found;
		},

		// Memory
		listNotes: ({ botId }) => ({ notes: state.notes[bot(botId).id] ?? [] }),
		getNote: ({ botId, name }) => {
			const note = (state.notes[botId] ?? []).find((n) => n.name === name);
			if (!note) throw new FakeHttpError(404, "not_found", `no note ${name}`);
			return note;
		},
		deleteNote: ({ botId, name }) => {
			state.notes[botId] = (state.notes[botId] ?? []).filter((n) => n.name !== name);
			return { ok: true };
		},
		approveNote: ({ botId, name }) => {
			const note = (state.notes[botId] ?? []).find((n) => n.name === name);
			if (note) delete note.pending;
			return { ok: true };
		},
		bringBackNote: ({ botId, name }) => {
			const note = (state.notes[botId] ?? []).find((n) => n.name === name);
			if (!note) throw new FakeHttpError(404, "not_found", `no note ${name}`);
			delete note.letGo;
			delete note.endsOn;
			delete note.pending;
			return { ok: true };
		},
		shareNotes: ({ botId, names }) => {
			const notes = (state.notes[botId] ?? []).filter((n) => names.includes(n.name));
			// Notes that look private, or that outside text wrote, stay with the bot.
			const keep = notes.filter((n) => n.outside || /password|salary|address|phone|health/i.test(n.body));
			const move = notes.filter((n) => !keep.includes(n));
			state.notes[botId] = (state.notes[botId] ?? []).filter((n) => !move.includes(n));
			state.sharedMemory.notes.push(...move.map((n) => ({ ...n, shared: true })));
			return { shared: move.length, keptPrivate: keep.length };
		},
		getSharedMemory: () => state.sharedMemory,
		listOpenWork: ({ botId }) => ({ items: state.openWork[bot(botId).id] ?? [] }),
		addOpenWork: ({ botId, text }) => {
			const item = { id: newId("ow"), text, done: false, createdAt: now() };
			(state.openWork[botId] ??= []).push(item);
			return item;
		},
		updateOpenWork: ({ botId, id, ...patch }) =>
			Object.assign(find(state.openWork[botId] ?? [], id, "open work item"), defined(patch)),
		deleteOpenWork: ({ botId, id }) => {
			state.openWork[botId] = (state.openWork[botId] ?? []).filter((item) => item.id !== id);
			return { ok: true };
		},

		// The computer
		getComputer: () => state.computer,
		getScreen: ({ botId, mode }) => {
			// Opening a screen wakes an asleep computer, as the real one does: starting, then awake a moment later.
			if (
				state.computer.status === "off" ||
				state.computer.status === "sleeping" ||
				state.computer.status === "starting"
			) {
				state.computer.status = "starting";
				hub.emit({ kind: "computer", state: state.computer });
				clock.setTimeout(() => {
					if (state.computer.status !== "starting") return;
					state.computer.status = "awake";
					hub.emit({ kind: "computer", state: state.computer });
				}, 1200);
			}
			return { url: `/__fake/screen?bot=${encodeURIComponent(botId)}&mode=${mode}`, expiresAt: now() + 60_000 };
		},
		setControl: ({ botId, take }) => {
			const screens = state.computer.screens.filter((s) => s.botId !== botId);
			state.computer.screens = [...screens, { botId, controller: take ? "user" : "bot" }];
			hub.emit({ kind: "computer", state: state.computer });
			return state.computer;
		},
		runMaintenance: ({ action }) => {
			state.computer.status = "maintenance";
			state.computer.job = { action };
			hub.emit({ kind: "computer", state: state.computer });
			const steps =
				action === "stop"
					? ["Saving the workspace", "Stopping"]
					: action === "update"
						? ["Saving the workspace", "Rebuilding on the current image", "Restoring the workspace"]
						: [
								action === "recover" ? "Recreating the computer" : "Discarding unsaved changes",
								"Restoring the last save",
							];
			steps.forEach((step, i) =>
				clock.setTimeout(
					() => {
						if (!state.computer.job) return;
						state.computer.job = { action, step };
						hub.emit({ kind: "computer", state: state.computer });
					},
					(i * 2_000) / steps.length,
				),
			);
			clock.setTimeout(() => {
				state.computer.job = undefined;
				state.computer.status = action === "stop" ? "off" : "awake";
				if (action !== "stop") state.computer.lastSavedAt = now();
				hub.emit({ kind: "computer", state: state.computer });
			}, 2_000);
			return state.computer;
		},
		getSetupScript: () => ({ script: state.setupScript }),
		putSetupScript: ({ script }) => {
			state.setupScript = script;
			return { script };
		},
		protectedInput: () => ({ ok: true }),
		startTeaching: ({ botId }) => ({ sessionId: `${bot(botId).id}-teach-${++counter}` }),
		stopTeaching: ({ botId }) => {
			const draft = {
				name: "export-weekly-list",
				description: "Export this week's list from the CRM to the shared folder",
				content:
					"1. Open the CRM and sign in with the saved login.\n2. Filter contacts by this week.\n3. Export as CSV.\n4. Save it to shared/exports/.",
			};
			// The draft lands in the chat as a card to save, test or discard, as the real backend posts it.
			const thread = `bot:${bot(botId).id}` as const;
			const card = { type: "skill-draft" as const, draft, state: "draft" as const };
			const entry = { kind: "card" as const, id: newId("card"), createdAt: now(), card };
			hub.commit(thread, [["p", ["entries"], threadView(thread).entries.length, 0, [entry]]]);
			return draft;
		},
		discardTeaching: () => ({ ok: true }),

		// Connectors
		listCatalog: ({ q, category }) => {
			const needle = q?.toLowerCase();
			return {
				entries: state.catalog.filter(
					(e) =>
						(category === undefined || e.category === category) &&
						(!needle || `${e.name} ${e.maker} ${e.description}`.toLowerCase().includes(needle)),
				),
			};
		},
		listBotTools: ({ botId }) => ({
			tools: FAKE_BOT_TOOLS.map((tool) => ({
				...tool,
				enabled: !(bot(botId).disabledTools ?? []).includes(tool.name),
			})),
		}),
		getCatalogEntry: ({ appId }) => find(state.catalog, appId, "app"),
		listAppEvents: ({ appId }) => ({ events: APP_EVENTS[find(state.catalog, appId, "app").id] ?? [] }),
		connectApp: ({ appId, skills }) => {
			const entry = find(state.catalog, appId, "app");
			// Connected for the first time: every bot gets it, as on the server.
			if (entry.connection?.status !== "connected")
				for (const one of state.bots) if (!one.appIds.includes(appId)) one.appIds = [...one.appIds, appId];
			entry.connection = { status: "connected", connectedAt: now() };
			if (skills)
				for (const skill of entry.skills)
					if (!state.skills.some((s) => s.appId === appId && s.name === skill.name))
						state.skills.push({
							id: newId("sk"),
							name: skill.name,
							description: skill.description,
							content: skill.description,
							scope: "app",
							appId,
							updatedAt: now(),
						});
			return { entry };
		},
		disconnectApp: ({ appId }) => {
			find(state.catalog, appId, "app").connection = undefined;
			return { ok: true };
		},
		updateConnection: ({ appId, ...patch }) => Object.assign(find(state.catalog, appId, "app"), defined(patch)),
		addCustomServer: ({ name, url, auth }) => {
			const host = safeHost(url);
			if (!host || !url.startsWith("https://"))
				throw new FakeHttpError(400, "invalid", "a remote MCP server is reached over https");
			const entry: CatalogEntry = {
				id: slug(name, (c) => state.catalog.some((e) => e.id === c)),
				name,
				maker: host,
				category: "developer" as const,
				icon: "",
				description: "Your own MCP server.",
				auth: auth?.kind === "oauth" ? "oauth" : auth?.kind === "token" || auth?.kind === "header" ? "api_key" : "none",
				skills: [],
				permissions: { reads: "auto" as const, writes: "approval" as const, tools: {} },
				custom: true,
				url,
				connection: { status: "connected", connectedAt: now() },
				health: { status: "ok", checkedAt: now(), toolCount: FAKE_SERVER_TOOLS.length },
				tools: FAKE_SERVER_TOOLS,
			};
			state.catalog.push(entry);
			return entry;
		},
		// A stand-in server: any https address answers with two tools, except hosts that say otherwise by name.
		searchServerRegistry: ({ q }) => ({
			servers: [
				{
					name: "app.example/notes",
					title: `${q} notes`,
					description: "A server the registry lists.",
					url: "https://mcp.example.com/mcp",
				},
			],
		}),
		testServer: ({ url, auth }) => {
			const host = safeHost(url);
			if (!host || !url.startsWith("https://"))
				return { ok: false, tools: [], error: "A remote MCP server is reached over https." };
			if (host.startsWith("down.")) return { ok: false, tools: [], error: `${host} did not answer.` };
			if (host.startsWith("auth.") && (!auth || auth.kind === "none"))
				return { ok: false, tools: [], needsSignIn: true, error: "This server needs a sign-in." };
			return { ok: true, tools: FAKE_SERVER_TOOLS.map((tool) => tool.name) };
		},
		checkConnection: ({ appId }) => {
			const entry = find(state.catalog, appId, "app");
			if (entry.custom) entry.health = { status: "ok", checkedAt: now(), toolCount: entry.tools?.length ?? 0 };
			return entry;
		},
		removeCustomServer: ({ appId }) => {
			const entry = find(state.catalog, appId, "app");
			if (!entry.custom) throw new FakeHttpError(400, "invalid", "only your own servers can be removed");
			state.catalog.splice(state.catalog.indexOf(entry), 1);
			for (const bot of state.bots) bot.appIds = bot.appIds.filter((id) => id !== appId);
			return { ok: true };
		},

		// Skills
		listHelperPresets: () => ({ presets: [] }),
		listSkills: ({ scope, botId, q }) => {
			const needle = q?.toLowerCase();
			return {
				skills: state.skills.filter(
					(s) =>
						(scope === undefined || s.scope === scope) &&
						(botId === undefined || s.botId === undefined || s.botId === botId) &&
						(!needle || `${s.name} ${s.description}`.toLowerCase().includes(needle)),
				),
			};
		},
		createSkill: ({ botId, files, ...fields }) => {
			const skill = withFiles(
				{ id: newId("sk"), ...fields, scope: botId ? "bot" : "user", botId, updatedAt: now() },
				files,
			);
			state.skills.push(skill);
			return skill;
		},
		readSkillFile: ({ id, path }) => {
			const file = skillFiles.get(id)?.get(path);
			if (!file) throw new FakeHttpError(404, "not_found", "no such file in that skill");
			return {
				path,
				size: fileSize(file),
				...(file.encoding === "base64" ? { base64: file.content } : { text: file.content }),
			};
		},
		putSkillFile: ({ id, file }) => withFiles(find(state.skills, id, "skill"), [file]),
		deleteSkillFile: ({ id, path }) => {
			const skill = find(state.skills, id, "skill");
			skillFiles.get(id)?.delete(path);
			return withFiles(skill, []);
		},
		updateSkill: ({ id, ...patch }) => {
			const skill = find(state.skills, id, "skill");
			const list = skillRevisions.get(id) ?? [];
			skillRevisions.set(id, [
				{
					version: (list[0]?.version ?? 0) + 1,
					name: skill.name,
					description: skill.description,
					content: skill.content,
					writtenAt: skill.updatedAt,
					replacedAt: now(),
					replacedBy: "owner",
				},
				...list,
			]);
			return Object.assign(skill, defined(patch), { updatedAt: now() });
		},
		listSkillRevisions: ({ id }) => {
			find(state.skills, id, "skill");
			return { revisions: skillRevisions.get(id) ?? [] };
		},
		restoreSkillRevision: ({ id, version }) => {
			const revision = (skillRevisions.get(id) ?? []).find((entry) => entry.version === Number(version));
			if (!revision) throw new FakeHttpError(404, "not_found", "no such version of that skill");
			return handlers.updateSkill({
				id,
				name: revision.name,
				description: revision.description,
				content: revision.content,
			});
		},
		deleteSkill: ({ id }) => {
			state.skills = state.skills.filter((s) => s.id !== id);
			return { ok: true };
		},
		shareSkill: ({ id }) =>
			Object.assign(find(state.skills, id, "skill"), { scope: "user" as const, botId: undefined }),
		previewGitHubSkills: ({ url }) => {
			const files = Object.entries(GITHUB_FILES).map(([path, content]) => ({ path, size: content.length }));
			if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+/.test(url))
				throw new FakeHttpError(400, "not_github", "paste a GitHub repository URL");
			if (url.endsWith("/empty")) throw new FakeHttpError(404, "no_skills", "that repository has no skills");
			return {
				skills: [
					{
						name: "release-notes",
						description: "Write release notes from merged PRs",
						content: "Group merged PRs by area and write one line each.",
						files,
					},
				],
			};
		},
		addGitHubSkills: ({ names }) => {
			const added = names.map((name): Skill =>
				withFiles(
					{
						id: newId("sk"),
						name,
						description: "Write release notes from merged PRs",
						content: "Group merged PRs by area and write one line each.",
						scope: "user",
						updatedAt: now(),
					},
					Object.entries(GITHUB_FILES).map(([path, content]) => ({ path, content })),
				),
			);
			state.skills.push(...added);
			return { skills: added };
		},

		// Routines, runs, usage
		// The fake keeps no usage ledger, so it measures no caps.
		usageCaps: () => ({ caps: [] }),
		listRoutines: ({ botId }) => ({ routines: state.routines.filter((r) => botId === undefined || r.botId === botId) }),
		// The fake keeps no schedules: each active routine's next run, when it falls in the span.
		routineCalendar: ({ from, to }) => ({
			runs: state.routines
				.filter((r) => r.active && r.nextRunAt !== undefined && r.nextRunAt >= from && r.nextRunAt < to)
				.map((r) => ({ routineId: r.id, botId: r.botId, at: r.nextRunAt! }))
				.sort((x, y) => x.at - y.at),
		}),
		getRoutine: ({ id }) => find(state.routines, id, "routine"),
		createRoutine: ({ endsAt, until, ...fields }) => {
			bot(fields.botId);
			const routine = {
				id: newId("rt"),
				...fields,
				color: fields.color ?? freeRoutineColor(state.routines.map((entry) => entry.color)),
				...(endsAt ? { endsAt } : {}),
				...(until ? { until } : {}),
			};
			state.routines.push(routine);
			hub.emit({ kind: "routines", botId: routine.botId });
			return routine;
		},
		updateRoutine: ({ id, ifUpdatedAt, endsAt, until, ...patch }) => {
			// As the server: a save from a copy older than the stored one is refused.
			const stored = find(state.routines, id, "routine");
			if (ifUpdatedAt !== undefined && stored.updatedAt !== undefined && stored.updatedAt !== ifUpdatedAt)
				throw new FakeHttpError(409, "conflict", "This routine changed since you opened it.");
			const routine = Object.assign(stored, defined(patch), { updatedAt: Date.now() });
			// As the server: null clears an end or an outcome, and a later end (or turning it on) un-ends it.
			if (endsAt === null) delete routine.endsAt;
			else if (endsAt !== undefined) routine.endsAt = endsAt;
			if (until === null) delete routine.until;
			else if (until !== undefined) routine.until = until;
			if (patch.active === true || endsAt === null || (endsAt !== undefined && endsAt > Date.now()))
				delete routine.ended;
			hub.emit({ kind: "routines", botId: routine.botId });
			return routine;
		},
		deleteRoutine: ({ id }) => {
			const gone = state.routines.find((r) => r.id === id);
			state.routines = state.routines.filter((r) => r.id !== id);
			if (gone) hub.emit({ kind: "routines", botId: gone.botId });
			return { ok: true };
		},
		testRoutine: ({ id }) => {
			const routine = find(state.routines, id, "routine");
			return startRun(routine.botId, routine.name, routine.id);
		},
		mintWebhook: ({ id }) => {
			const routine = find(state.routines, id, "routine");
			const hookId = newId("wh");
			const kept = routine.triggers.find((existing) => existing.kind === "webhook");
			const trigger = { ...kept, kind: "webhook" as const, id: hookId };
			routine.triggers = [...routine.triggers.filter((existing) => existing.kind !== "webhook"), trigger];
			return { trigger, url: `https://bots.knightcode.dev/hooks/${hookId}/${newId("secret")}` };
		},
		routineFeed: () => (feed ? { on: true, createdAt: feed } : { on: false }),
		mintRoutineFeed: () => {
			feed = Date.now();
			return { url: `https://bots.knightcode.dev/feeds/routines/${newId("feed")}.ics`, createdAt: feed };
		},
		stopRoutineFeed: () => {
			feed = undefined;
			return { ok: true };
		},
		testWebhook: ({ id }) => {
			const routine = find(state.routines, id, "routine");
			if (!routine.active) return { fired: 0, ignored: "The routine is paused or has ended." };
			startRun(routine.botId, routine.name, routine.id);
			return { fired: 1 };
		},
		estimateWatch: ({ trigger }) => {
			if (trigger.kind !== "watch" || trigger.target === "connector") return { computerHoursPerMonth: 0 };
			// Checks that need the computer run at most hourly while it sleeps; each keeps it up for its 10-minute idle time.
			const checksPerMonth = (30 * 24 * 60) / Math.max(60, trigger.everyMinutes);
			return { computerHoursPerMonth: Math.round(((checksPerMonth * 10) / 60) * 10) / 10 };
		},
		listRuns: ({ botId, routineId, status, from, to }) => ({
			runs: state.runs.filter(
				(r) =>
					(botId === undefined || r.botId === botId) &&
					(routineId === undefined || r.routineId === routineId) &&
					(status === undefined || r.status === status) &&
					(from === undefined || r.startedAt >= from) &&
					(to === undefined || r.startedAt <= to),
			),
		}),
		stopRun: ({ id }) => Object.assign(find(state.runs, id, "run"), { status: "stopped" as const, endedAt: now() }),
		listUsage: () => ({ rows: state.usage }),

		// Pages
		listPages: ({ q }) => ({
			pages: state.pages
				.filter((p) => !q || p.title.toLowerCase().includes(q.toLowerCase()))
				.map(({ id, title, ownerBotId, pinned, updatedAt }) => ({ id, title, ownerBotId, pinned, updatedAt })),
		}),
		getPage: ({ id }) => find(state.pages, id, "page"),
		deletePage: ({ id }) => {
			find(state.pages, id, "page");
			state.pages = state.pages.filter((p) => p.id !== id);
			shared.delete(id);
			hub.emit({ kind: "page", pageId: id, version: 0 });
			return { ok: true };
		},
		pinPage: ({ id, pinned }) => {
			const page = find(state.pages, id, "page");
			page.pinned = pinned;
			hub.emit({ kind: "page", pageId: id, version: page.version });
			return { ok: true };
		},
		updatePage: ({ id, baseVersion, ...patch }) => {
			const page = find(state.pages, id, "page");
			if (page.version !== baseVersion)
				throw new FakeHttpError(409, "conflict", "the page changed since you opened it");
			return savePage(page, defined(patch));
		},
		getPageVersion: ({ id, version }) => pageVersion(id, version),
		restorePageVersion: ({ id, version }) => {
			const { title, blocks } = pageVersion(id, version);
			return savePage(find(state.pages, id, "page"), { title, blocks: structuredClone(blocks) });
		},
		listPageVersions: ({ id }) => {
			const page = find(state.pages, id, "page");
			return {
				versions: Array.from({ length: page.version }, (_, i) => ({
					version: page.version - i,
					updatedAt: page.updatedAt - i * 3_600_000,
					author: i === 0 ? bot(page.ownerBotId).name : "You",
				})),
			};
		},
		pressPageButton: ({ id, blockId }) => {
			const page = find(state.pages, id, "page");
			const block = page.blocks.find((b) => b.id === blockId);
			if (block?.type !== "button") throw new FakeHttpError(404, "not_found", `no button ${blockId}`);
			if (block.action.kind === "routine") return { runId: testRoutineId(block.action.routineId) };
			const approval = {
				id: newId("appr"),
				botId: page.ownerBotId,
				digest: `sha256:${newId("d")}`,
				action: { tool: `${block.action.appId}.${block.action.tool}`, title: block.label },
				expiresAt: now() + 3_600_000,
				state: "pending" as const,
			};
			state.approvals.push(approval);
			return { approval };
		},
		exportPage: ({ id }) => ({ fileId: `${find(state.pages, id, "page").id}-export-${++counter}` }),
		getPageShare: ({ id }) => {
			find(state.pages, id, "page");
			return shared.has(id) ? { access: "link", url: `https://fake/p/${shared.get(id)}` } : { access: "private" };
		},
		setPageShare: ({ id, access }) => {
			find(state.pages, id, "page");
			if (access === "private") shared.delete(id);
			else if (!shared.has(id)) shared.set(id, newId("share"));
			return shared.has(id) ? { access: "link", url: `https://fake/p/${shared.get(id)}` } : { access: "private" };
		},

		// Inbox and tasks
		listInbox: () => ({ items: state.inbox, tasks: state.tasks }),
		markInboxRead: () => {
			const unread = state.inbox.filter((item) => !item.read);
			for (const item of unread) {
				item.read = true;
				hub.emit({ kind: "inbox", item });
			}
			return { marked: unread.length };
		},
		updateInboxItem: ({ id, ...patch }) => {
			const item = Object.assign(find(state.inbox, id, "inbox item"), defined(patch));
			hub.emit({ kind: "inbox", item });
			return item;
		},
		createTask: (fields) => {
			const task = { id: newId("task"), ...fields, status: "open" as const, source: "user" as const, createdAt: now() };
			state.tasks.push(task);
			return task;
		},
		updateTask: ({ id, ...patch }) => Object.assign(find(state.tasks, id, "task"), defined(patch)),

		// Group chats
		createGroup: ({ name, memberIds, leadId }) => {
			for (const id of memberIds) bot(id);
			if (!memberIds.includes(leadId)) throw new FakeHttpError(400, "invalid", "the lead must be a member");
			const group = {
				id: slug(name, (c) => state.groups.some((g) => g.id === c)),
				name,
				memberIds,
				leadId,
				turnBudget: 12,
				pinned: false,
				unread: 0,
				needsYou: false,
				createdAt: now(),
			};
			state.groups.push(group);
			hub.emit({ kind: "group", group });
			return group;
		},
		getGroup: ({ groupId }) => find(state.groups, groupId, "group"),
		updateGroup: ({ groupId, ...patch }) => {
			const group = Object.assign(find(state.groups, groupId, "group"), defined(patch));
			hub.emit({ kind: "group", group });
			return group;
		},
		deleteGroup: ({ groupId }) => {
			state.groups = state.groups.filter((g) => g.id !== groupId);
			return { ok: true };
		},

		// Settings
		getApprovalSettings: () => state.approvalSettings,
		updateApprovalSettings: (patch) => Object.assign(state.approvalSettings, defined(patch)),
		listSecurityEvents: () => ({
			events: [
				{
					id: "3",
					at: now() - 5 * 60_000,
					kind: "vault" as const,
					text: "Finley used the credential Billing API",
					botId: state.bots[0]?.id,
				},
				{ id: "2", at: now() - 2 * 60 * 60_000, kind: "app" as const, text: "Connected Gmail" },
				{ id: "1", at: now() - 26 * 60 * 60_000, kind: "sign-in" as const, text: "Signed in on the web" },
			].map(({ botId, ...event }) => ({ ...event, ...(botId ? { botId } : {}) })),
		}),
		getCodingSettings: () => codingSettings(),
		setCodingModel: ({ model }) => {
			codingModel = model ?? undefined;
			return codingSettings();
		},
		getLocalModels: () => localModels(),
		findLocalModels: ({ url }) => {
			if (!/^http:\/\//.test(url))
				throw new FakeHttpError(400, "local_models", "Use an http:// address, such as http://localhost:11434/v1.");
			return { models: ["llama3.1:8b", "qwen2.5-coder:14b", "nomic-embed-text"] };
		},
		saveLocalServer: ({ id, name, url, key, models, vision, contextWindow }) => {
			const before = localServers.find((server) => server.id === id);
			const next: LocalModelServer = {
				id: before?.id ?? `srv${localServers.length + 1}`,
				name,
				url,
				models,
				...((vision ?? before?.vision)?.length
					? { vision: (vision ?? before?.vision)!.filter((m) => models.includes(m)) }
					: {}),
				contextWindow: contextWindow ?? before?.contextWindow ?? 32_768,
				hasKey: Boolean(key) || (before?.hasKey ?? false),
			};
			localServers = before
				? localServers.map((server) => (server.id === next.id ? next : server))
				: [...localServers, next];
			return localModels();
		},
		removeLocalServer: ({ id }) => {
			localServers = localServers.filter((server) => server.id !== id);
			return localModels();
		},
		getComputerModel: () => (computerModel ? { model: computerModel } : {}),
		setComputerModel: ({ model }) => {
			computerModel = model;
			return model ? { model } : {};
		},
		getBackupModels: () => ({ models: backupModels }),
		setBackupModels: ({ models }) => {
			backupModels = models;
			return { models };
		},
		listVault: () => ({ items: state.vault }),
		putVault: ({ value: _value, ...meta }) => {
			// The value is discarded here; the real backend seals it and never returns it.
			const item = {
				id: newId("v"),
				...meta,
				...(meta.kind === "login"
					? {
							fields: _value.trim().startsWith("{")
								? Object.keys(JSON.parse(_value) as object)
								: ["username", "password"],
						}
					: {}),
				createdAt: now(),
			};
			state.vault.push(item);
			return item;
		},
		deleteVault: ({ id }) => {
			state.vault = state.vault.filter((v) => v.id !== id);
			return { ok: true };
		},
		getOnePassword: () => state.onePassword,
		connectOnePassword: () => {
			state.onePassword = { connected: true, account: "raghav@example.com" };
			return { url: "/__fake/1password" };
		},
		disconnectOnePassword: () => {
			state.onePassword = { connected: false };
			return { ok: true };
		},
		getPayments: () => state.payments,
		linkWallet: () => {
			state.payments.linked = true;
			return { url: "/__fake/link-wallet" };
		},
		setSpendLimits: ({ limits }) => Object.assign(state.payments, { limits }),
		getFinance: () => state.finance,
		linkBank: () => ({ linkToken: newId("link") }),
		completeBankLink: () => {
			state.finance.accounts.push({
				id: newId("acc"),
				name: "Savings",
				type: "bank",
				mask: "0042",
				balance: 1800,
				currency: "USD",
			});
			return state.finance;
		},
		unlinkBank: ({ id }) => {
			state.finance.accounts = state.finance.accounts.filter((a) => a.id !== id);
			return { ok: true };
		},
		getHomeRouting: () => state.homeRouting,
		updateHomeRouting: (patch) => Object.assign(state.homeRouting, defined(patch)),
		getTailscale: () => state.tailscale,
		joinTailscale: ({ exitNode }) => Object.assign(state.tailscale, { joined: true, hasKey: true, exitNode }),
		leaveTailscale: () => Object.assign(state.tailscale, { joined: false, exitNode: undefined }),

		// Channels
		getChannels: () => state.channels,
		createTelegramCode: ({ botId }) => ({
			code: `KC-${(botId ? bot(botId).id : "all").slice(0, 3).toUpperCase()}-${String(4821 + counter++).padStart(4, "0")}`,
			expiresAt: now() + 10 * 60_000,
		}),
		slackInstall: () => ({ url: "/__fake/slack-install" }),
		createSlackChannelCode: ({ botId }) => ({
			code: `KC${(botId ? bot(botId).id : "all").slice(0, 2).toUpperCase()}${String(4821 + counter++).padStart(4, "0")}`,
			expiresAt: now() + 10 * 60_000,
		}),
		linkSlackDms: ({ botId }) => {
			const link = {
				id: newId("ch"),
				channel: "slack" as const,
				...(botId ? { botId: bot(botId).id } : {}),
				externalId: "slack:U123",
				label: "Slack direct messages",
				createdAt: now(),
			};
			state.channels.links.push(link);
			return link;
		},
		updateChannelLink: ({ id, botId, ...patch }) => {
			const link = Object.assign(find(state.channels.links, id, "channel link"), defined(patch));
			// A pin to a bot, or null: shared by every bot again.
			if (botId === null) delete link.botId;
			else if (botId !== undefined) link.botId = botId;
			return link;
		},
		deleteChannelLink: ({ id }) => {
			state.channels.links = state.channels.links.filter((l) => l.id !== id);
			return { ok: true };
		},

		// Billing
		getBilling: () => state.billing,
		subscribe: () => ({ url: "/__fake/checkout?plan=monthly" }),
		cancelSubscription: () => Object.assign(state.billing, { renewsAt: undefined }),
		topUp: ({ amount }) => {
			const fee = Math.round((amount * FEE_RATE + FEE_FIXED) * 100) / 100;
			const credited = Math.round(((amount - fee) / CREDIT_MARKUP) * 100) / 100;
			state.billing.receipts.unshift({ id: newId("rc"), at: now(), amount, fee, credited });
			state.billing.credits = Math.round((state.billing.credits + credited) * 100) / 100;
			return { url: `/__fake/checkout?amount=${amount}` };
		},
		setSpendingLimit: ({ limit }) => Object.assign(state.billing, { spendingLimit: limit }),
		setAutoTopUp: (autoTopUp) => Object.assign(state.billing, { autoTopUp }),
	};

	/** Moves an approval out of pending: the card, the inbox item and every client hear about it. */
	function settleApproval(approval: Approval, outcome: "allowed" | "denied" | "expired"): void {
		approval.state = outcome;
		hub.patchCards(
			(e) => e.kind === "card" && e.card.type === "approval" && e.card.approval.id === approval.id,
			(index) => [["s", ["entries", index, "card", "approval", "state"], outcome]],
		);
		settleInbox((item) => item.approvalId === approval.id);
		hub.emit({ kind: "approval", approval });
	}

	/** Expires every pending approval whose time is up. Checked whenever approvals are read or answered. */
	function expireDue(): void {
		for (const approval of state.approvals)
			if (approval.state === "pending" && now() > approval.expiresAt) settleApproval(approval, "expired");
	}

	function history(key: ThreadKey, before: string | undefined, limit: number | undefined): ConversationView {
		const view = threadView(key);
		const end = before ? view.entries.findIndex((e) => e.id === before) : view.entries.length;
		const stop = end < 0 ? view.entries.length : end;
		const start = Math.max(0, stop - (limit ?? 50));
		return { entries: view.entries.slice(start, stop), running: view.running, hasEarlier: start > 0 };
	}

	function react(key: ThreadKey, entryId: string, emoji: string): { ok: true } {
		const index = threadView(key).entries.findIndex((e) => e.id === entryId);
		const entry = index < 0 ? undefined : message(threadView(key).entries[index]!);
		if (!entry) throw new FakeHttpError(404, "not_found", `no message ${entryId}`);
		const reactions = (entry.reactions ?? []).map((r) => ({ ...r }));
		const existing = reactions.find((r) => r.emoji === emoji);
		if (!existing) reactions.push({ emoji, count: 1, mine: true });
		else if (existing.mine) Object.assign(existing, { count: existing.count - 1, mine: false });
		else Object.assign(existing, { count: existing.count + 1, mine: true });
		hub.commit(key, [["s", ["entries", index, "reactions"], reactions.filter((r) => r.count > 0)]]);
		return { ok: true };
	}

	/** Keeps the version being replaced, then writes the patch as the next version. */
	function savePage(page: Page, patch: Partial<Page>): Page {
		const versions = pageHistory.get(page.id) ?? [];
		versions.push(structuredClone(page));
		pageHistory.set(page.id, versions);
		return Object.assign(page, patch, { version: page.version + 1, updatedAt: now() });
	}

	function pageVersion(id: string, version: string): Page {
		const page = find(state.pages, id, "page");
		const wanted = Number(version);
		const found = page.version === wanted ? page : pageHistory.get(id)?.find((p) => p.version === wanted);
		if (!found) throw new FakeHttpError(404, "not_found", `no version ${version} of ${id}`);
		return found;
	}

	function testRoutineId(routineId: string): string {
		const routine = find(state.routines, routineId, "routine");
		return startRun(routine.botId, routine.name, routine.id).id;
	}

	function cardEntry(entryId: string): { matterId?: string } | undefined {
		for (const b of state.bots)
			for (const entry of threadView(`bot:${b.id}`).entries)
				if (entry.id === entryId && entry.kind === "card" && entry.card.type === "nudge")
					return { matterId: entry.card.matterId };
		return undefined;
	}

	async function fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
		const request = input instanceof Request ? input : new Request(input, init);
		const url = new URL(request.url);
		const match = matchRoute(request.method, url.pathname);
		if (!match) return Response.json({ error: "not_found" }, { status: 404 });
		const { route, params } = match;
		try {
			// A GET has only path params; every other field is the JSON body (a DELETE may send none).
			const text = route.method === "GET" ? "" : await request.text();
			const body: unknown =
				text === ""
					? {}
					: (() => {
							try {
								return JSON.parse(text) as unknown;
							} catch {
								return undefined;
							}
						})();
			if (typeof body !== "object" || body === null || Array.isArray(body))
				throw new FakeHttpError(400, "invalid", "expected a JSON object");
			const input = parse(route.request, { ...body, ...params });
			// The matcher pairs each route with its own handler; TypeScript cannot correlate the two unions.
			const handler = handlers[route.name] as (request: unknown) => unknown;
			const result = await handler(input);
			// Checked as the client will see it: JSON drops undefined fields. A bad response is the fake's bug, not the caller's.
			const json: unknown = JSON.parse(JSON.stringify(result ?? null));
			try {
				return Response.json(parse(route.response, json));
			} catch (error) {
				return Response.json(
					{ error: "fake_bug", message: error instanceof Error ? error.message : "bad response" },
					{ status: 500 },
				);
			}
		} catch (error) {
			if (error instanceof FakeHttpError)
				return Response.json({ error: error.code, message: error.message }, { status: error.status });
			if (error instanceof ProtocolError)
				return Response.json({ error: "invalid", message: error.message }, { status: 400 });
			throw error;
		}
	}

	return {
		seed,
		state,
		clock,
		fetch: fetch as typeof globalThis.fetch,
		connect: () => hub.connect(),
		executed: (approvalId) => executions.get(approvalId) ?? 0,
	};
}

/** The request's fields without the undefined ones, so `Object.assign` never clears a field by accident. */
function defined<T extends object>(value: T): Partial<T> {
	return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as Partial<T>;
}

const FAKE_BOT_TOOLS = [
	{ name: "web_search", description: "Search the web." },
	{ name: "web_fetch", description: "Read a web page." },
	{ name: "send_email", description: "Send an email from the bot's own address." },
	{ name: "save_page", description: "Build a page shown in the app." },
	{ name: "save_note", description: "Remember one fact for later chats." },
	{ name: "message_bot", description: "Message another of your bots." },
	{ name: "generate_image", description: "Make an image." },
	{ name: "bash", description: "Run a command on the computer." },
];

const FAKE_SERVER_TOOLS = [
	{ name: "search", description: "Search the server's records.", read: true },
	{ name: "create_record", description: "Create a record.", read: false },
];

function safeHost(url: string): string | undefined {
	try {
		return new URL(url).host;
	} catch {
		return undefined;
	}
}
