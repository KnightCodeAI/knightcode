// bots-api's process: the app and the sockets on one HTTP server, and the bots whose work starts here (runtime rule 1:
// a message wakes its bot in the process that received it). `main` starts it from the environment; tests start two
// over one database, as two copies of the image would run.
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import {
	type BotActionsConfig,
	type BotComputersConfig,
	type BotPaymentsConfig,
	type CodingStartConfig,
	botComputer,
	computerProviders,
	createDesktopRelay,
	createScreens,
	type BotNudgesConfig,
	type BotRoutinesConfig,
	dispatchEvent,
	type BotRunner,
	cardsChanged,
	channelToBot,
	resolveInboxItem,
	createBotHost,
	groupView,
	ownerPresence,
	runGroup,
	createBotRunner,
	accountConnectors,
	gateContext,
	inputHooks,
	openChannels,
	learnStyleFromGmail,
	toolsChanged,
	wakeRun,
	webSignIns,
} from "@knightcode/bots-adapters";
import { BACKGROUND_CONTEXT } from "@knightcode/chord/context";
import { recordSecurityEvent } from "@knightcode/bots-core/account";
import { answerClientApproval, botApprovals } from "@knightcode/bots-core/approvals";
import { COMPUTER_DENIED_NOTE } from "@knightcode/bots-core/threads";
import { groupOf } from "@knightcode/bots-core/groups";
import { withAttachedFiles } from "@knightcode/bots-core/files";
import { mailEvent } from "@knightcode/bots-core/routines";
import { sessionLive, verifyTicket } from "@knightcode/bots-core/auth";
import type { FakeSeed } from "@knightcode/bots-protocol";
import { importSeed } from "./dev-seed.ts";
import { accountBotIds, accountModels, BotError } from "@knightcode/bots-core/bots";
import { accountCredentials, signedInToProvider } from "@knightcode/bots-core/vault";
import { type AccountConnectors, type ConnectorsConfig, REVOKE_RETRY_MS } from "@knightcode/bots-core/connectors";
import { jobKeys } from "@knightcode/bots-ports";
import { scopedDatabase } from "@knightcode/bots-db";
import { createApp } from "./app.ts";
import { holdDiscordGateway, meetingStatus } from "@knightcode/bots-adapters";
import { type ChatAppRouting, type RouteJudge } from "@knightcode/bots-core/channels";
import { modelHelper } from "@knightcode/bots-core/memory";
import { botFrame, botModelChanged, type BotWork } from "./bot-frames.ts";
import type { ApiComposition } from "./composition.ts";
import { stopAccountBots } from "./stop-bots.ts";
import { SocketHub } from "./sockets/hub.ts";
import { serveSockets } from "./sockets/serve.ts";

/** A running bots-api. */
export interface ApiServer {
	server: Server;
	/** The port it listens on (the composition's, or the one given by the system for port 0). */
	port: number;
	runner: BotRunner;
	/** An account's connectors as this process reaches them (what the worker's connector jobs call, in tests). */
	connectors(accountId: string): AccountConnectors;
	/** Automatic preparation as this process runs it (what the worker's nudges job calls, in tests). */
	nudges: BotNudgesConfig;
	/** A file on a bot's computer, as its share_file reads it (`~/` is the bot's home); for the evals' checks. */
	computerFile(accountId: string, botId: string, path: string): Promise<Uint8Array | undefined>;
	/** The files in a bot's home folder on its computer (not hidden ones); for the evals' checks. */
	computerFiles(accountId: string, botId: string): Promise<string[]>;
	/** Stops taking requests and sockets, hands the bots back once their current step is stored. */
	stop(): Promise<void>;
}

/** Options a test changes: how fast an idle bot closes, how long a dead process holds its bots. */
export interface ApiServerOptions {
	idleMs?: number;
	leaseTtlMs?: number;
	/** Preparation sources beside each bot's own: the evals' made-up systems only. */
	observations?: BotNudgesConfig["observations"];
}

/** Starts the server on `composition.port` (0 for any free port). */
export async function startApi(composition: ApiComposition, options: ApiServerOptions = {}): Promise<ApiServer> {
	const pool = composition.database.pool;
	const database = scopedDatabase(pool);
	// A note for the model only, as a follow-up input: it starts the bot again, or waits behind its run. The runner it
	// wakes is made below; the note is only ever sent once it exists.
	let runnerRef: BotRunner | undefined;
	// A note after a card: chats whose run stopped for the card hear the answer of the run it starts.
	const tellBot = (accountId: string, botId: string, note: string, requestId: string) =>
		wakeRun(pool, runnerRef!, accountId, botId, { requestId, content: note, whenBusy: "followUp", afterCard: true });
	const channels = openChannels(composition.channels, { database, kek: composition.kek, sessionSecret: composition.sessionSecret, appOrigin: composition.appOrigin });
	// A message in a chat shared by the account's bots that names none of them: the router model (the owner's Routing
	// helper, else the main bot's model) picks the bot it is for.
	const judge: RouteJudge = (accountId, model, system, user) =>
		modelHelper(accountModels(composition.models, accountCredentials(database, composition.kek, accountId)), model)(system, user);
	// The chat apps linked by a code hand their messages to bots as Telegram's do; Discord's arrive over its gateway,
	// which one process holds at a time.
	const chatRouting: ChatAppRouting = {
		database,
		judge,
		toBot: (link, inbound, options) =>
			channelToBot(pool, database, runnerRef!, link, inbound, options, {
				senders: channels.senders,
				appOrigin: composition.appOrigin,
				approvals: (link, decision) => answerFromChat(link.accountId, link.botId, decision),
			}),
		notice: (channel, externalChat, text) => channels.chatNotice(channel, externalChat, text),
	};
	const botChannels = { senders: channels.senders, appOrigin: composition.appOrigin, mailDomain: composition.channels.mailDomain };
	const push = composition.push ? { push: composition.push } : {};
	const routines: BotRoutinesConfig = { pool, database, runner: () => runnerRef!, jobs: composition.jobs, ...push };
	// Automatic preparation: set after the connectors below, which its app sources read.
	let nudges: BotNudgesConfig;
	const { sandboxOrigin, panelAncestors, ...connectorEdges } = composition.connectors;
	const connectorConfig = {
		...connectorEdges,
		appOrigin: composition.appOrigin,
		// A revoke the provider did not answer is tried again by the worker's connector-revoke job, until it goes through.
		retryRevokes: (accountId: string) =>
			composition.jobs.add("connector-revoke", { accountId }, { jobKey: jobKeys.connectorRevoke(accountId), runAt: new Date(Date.now() + REVOKE_RETRY_MS) }),
		// App events the provider did not register or remove are tried again by the worker's app-triggers job.
		retryAppTriggers: (accountId: string) =>
			composition.jobs.add("app-triggers", { accountId }, { jobKey: jobKeys.appTriggers(accountId), runAt: new Date(Date.now() + REVOKE_RETRY_MS) }),
		// Gmail connected: the owner's writing style is learned from their sent email, in the background.
		onConnected: (accountId: string, appId: string) => {
			if (appId === "gmail") void learnStyleFromGmail(connectors, { database, models: composition.models, kek: composition.kek }, accountId);
			// Every bot was given the app: each builds its tools again.
			void database
				.account(accountId, (sql) => accountBotIds(sql))
				.then((ids) => Promise.all(ids.map((botId) => toolsChanged(pool, botId))))
				.catch((error: unknown) => console.error("app connected: bots not told", error));
		},
	};
	const connectors: ConnectorsConfig = { ...connectorConfig, database, storage: composition.storage };
	const payments: BotPaymentsConfig = { ...composition.payments, appOrigin: composition.appOrigin };
	// The owner's desktop app: its socket is served here, and a run on any process reaches it through the relay.
	const desktop = createDesktopRelay(pool, composition.fanout);
	const computers: BotComputersConfig = {
		pool,
		database,
		jobs: composition.jobs,
		storage: composition.storage,
		kek: composition.kek,
		provider: composition.computerProvider ?? computerProviders(composition.computers, database),
		home: { pool, database, kek: composition.kek, models: composition.models, relay: desktop },
		...(composition.computers.idleMs ? { idleMs: composition.computers.idleMs } : {}),
	};
	// A bot's screen in the owner's browser: its URLs are signed like sessions and point at this site.
	const screens = createScreens({
		computers,
		secret: composition.sessionSecret,
		origin: composition.appOrigin,
		fanout: composition.fanout,
	});
	// Coding runs: started on the bots' computers, reporting here with their run token.
	const coding: CodingStartConfig = {
		pool,
		database,
		kek: composition.kek,
		runner: () => runnerRef!,
		...(composition.events.githubApp ? { githubApp: composition.events.githubApp } : {}),
		computers,
		sessionSecret: composition.sessionSecret,
		appOrigin: composition.appOrigin,
		mailDomain: composition.channels.mailDomain,
	};
	const finance = composition.payments.bank ? { database, kek: composition.kek, bank: composition.payments.bank } : undefined;
	nudges = { pool, database, models: composition.models, kek: composition.kek, jobs: composition.jobs, runner: () => runnerRef!, connectors, ...push, ...(options.observations ? { observations: options.observations } : {}) };
	const actions: BotActionsConfig = {
		pool,
		database,
		models: composition.models,
		kek: composition.kek,
		jobs: composition.jobs,
		tellBot,
		connectors,
		channels: botChannels,
		harnessOf: (botId) => runnerRef?.held(botId)?.harness,
		...(composition.events.githubApp ? { githubApp: composition.events.githubApp } : {}),
		...(composition.adapters ? { adapters: composition.adapters } : {}),
		...push,
		payments,
		devVaultOrigins: composition.devVaultOrigins,
		coding,
		...(composition.meetings ? { meetings: composition.meetings } : {}),
	};
	/**
	 * The owner's yes or no from their own chat: answers the bot's one waiting approval as the app's buttons do. A
	 * purchase needs their passkey, and several waiting cards are answered in the app; with none the message is the bot's.
	 */
	const answerFromChat = async (accountId: string, botId: string, decision: "allow" | "deny"): Promise<string | undefined> => {
		const pending = await database.account(accountId, (sql) => botApprovals(sql, botId, "pending"));
		if (pending.length === 0) return undefined;
		const where = `${composition.appOrigin}/bots/${encodeURIComponent(botId)}`;
		if (pending.length > 1) return `${pending.length} cards wait for you; answer them in KnightCode Bots: ${where}`;
		const approval = pending[0]!;
		if (approval.action.spend !== undefined || approval.why?.kind === "spend")
			return `"${approval.action.title}" is a purchase: confirm it with your passkey in KnightCode Bots: ${where}`;
		const { result } = await answerClientApproval(gateContext(actions, accountId, botId), approval.id, decision);
		if (decision === "deny" && approval.action.tool === "computer.use") await tellBot(accountId, botId, COMPUTER_DENIED_NOTE, `computer-denied:${approval.id}`);
		await resolveInboxItem({ pool, database, jobs: composition.jobs, ...push }, accountId, { approvalId: approval.id });
		await cardsChanged(pool, botId);
		if (decision === "allow" && result === "ok") return `Allowed: ${approval.action.title}.`;
		if (decision === "deny" && (result === "ok" || result === "revoked")) return `Declined: ${approval.action.title}.`;
		return `"${approval.action.title}" was already answered or has expired.`;
	};
	const host = createBotHost(pool, {
		desktop,
		...(options.observations ? { observations: options.observations } : {}),
		models: composition.models,
		storage: composition.storage,
		kek: composition.kek,
		fanout: composition.fanout,
		jobs: composition.jobs,
		tellBot,
		connectors: connectorConfig,
		channels: botChannels,
		runner: () => runnerRef!,
		...(composition.meetings ? { meetings: composition.meetings } : {}),
		...(composition.events.githubApp ? { githubApp: composition.events.githubApp } : {}),
		...(composition.adapters ? { adapters: composition.adapters } : {}),
		...push,
		payments,
		computers,
		devVaultOrigins: composition.devVaultOrigins,
		coding,
		...(composition.searchKey ? { searchKey: composition.searchKey } : {}),
	});
	const files = { database, storage: composition.storage, kek: composition.kek };
	const credentials = (accountId: string) => accountCredentials(database, composition.kek, accountId);
	const signIns = webSignIns(pool, composition.fanout);
	// Around each input the holder takes: recall before it, a chat's reply and a routine's grant after it.
	const inputs = inputHooks(pool, composition.fanout, host.inputHooks);
	const runner = createBotRunner({
		inputHooks: host.inputHooks,
		pool,
		fanout: composition.fanout,
		harnessOptions: host.harnessOptions,
		onOpen: async (bot) => {
			await host.onOpen(bot);
			await inputs.onOpen(bot);
		},
		onClose: async (bot) => {
			inputs.onClose(bot);
			await host.onClose(bot);
		},
		// The host arms the bot's alarm from its wake and its routines' deadlines.
		onWake: (bot, wake) => host.onWake(bot, wake),
		...(options.idleMs !== undefined ? { idleMs: options.idleMs } : {}),
		...(options.leaseTtlMs !== undefined ? { leaseTtlMs: options.leaseTtlMs } : {}),
	});
	runnerRef = runner;
	const groupsConfig = { pool, database, models: composition.models, kek: composition.kek };
	const work: BotWork = {
		pool,
		database,
		runner,
		files,
		models: composition.models,
		cards: { database, inbox: { pool, database, jobs: composition.jobs, ...push }, computers, tellBot },
		computers,
	};

	const app = createApp({
		pool,
		expectedMigrations: composition.expectedMigrations,
		routes: {
			pool,
			database,
			sessionSecret: composition.sessionSecret,
			models: composition.models,
			files,
			modelChanged: (principal, botId, model) => botModelChanged(work, principal.accountId, botId, model),
			nudges,
			credentials,
			kek: composition.kek,
			devVaultOrigins: composition.devVaultOrigins,
			gateContext: ({ accountId }, botId) => gateContext(actions, accountId, botId),
			cardsChanged: async (accountId, botId) => {
				await cardsChanged(pool, botId);
				// An answer usually comes after the bot went idle: opening it reads its cards again and writes the view, so
				// the chat shows the answer now rather than at the bot's next run.
				if (!runner.held(botId))
					void runner.wake(botId, accountId).catch((error: unknown) => console.error(`bot ${botId}: cards`, error));
			},
			inbox: { pool, database, jobs: composition.jobs, ...push },
			tellBot,
			connectorRoutes: {
				connectors: (accountId) => accountConnectors(connectors, composition.kek, accountId),
				toolsChanged: (botId) => toolsChanged(pool, botId),
				sandboxOrigin,
			},
			signIns: {
				begin: ({ accountId }, provider) => {
					const store = credentials(accountId);
					// The login writes the credential to the account's store itself.
					return signIns.begin(accountId, provider, async (interaction) => {
						await accountModels(composition.models, store).login(provider, "oauth", interaction);
						await signedInToProvider({ database, models: composition.models, credentials: store, accountId }, provider);
					});
				},
				read: ({ accountId }, provider) => signIns.read(accountId, provider),
				answer: ({ accountId }, provider, value) => signIns.answer(accountId, provider, value),
				cancel: ({ accountId }, provider) => signIns.cancel(accountId, provider),
			},
			signedIn: (accountId, text) =>
				database.account(accountId, (sql) => recordSecurityEvent(sql, accountId, { kind: "sign-in", text })).catch((error: unknown) => console.error("security log", error)),
			routineRoutes: { config: routines, appOrigin: composition.appOrigin },
			computerRoutes: { config: computers, screens },
			toolChoices: (accountId, botId) => host.toolChoices(botId, accountId),
			pointAt: async (accountId, botId, x, y) => {
				const computer = await botComputer(computers, actions, { storage: composition.storage }, accountId, botId);
				try {
					return await computer.pointAt(x, y);
				} finally {
					await computer.release();
				}
			},
			finishRecording: async (accountId, botId) => {
				const computer = await botComputer(computers, actions, { storage: composition.storage }, accountId, botId);
				try {
					await computer.finishRecording();
				} finally {
					await computer.release();
				}
			},
			desktop,
			codingRoutes: { config: coding },
			billingRoutes: { payments, ...(finance ? { finance } : {}), appOrigin: composition.appOrigin, jobs: composition.jobs },
			routines: {
				dispatch: (event, perAccount) => dispatchEvent(routines, event, perAccount),
				slackNames: (event) => async (accountId) => {
					const { rows } = await database.system("slack: installer", (sql) =>
						sql.query<{ owner_user_id: string | null }>("SELECT owner_user_id FROM slack_teams WHERE team_id = $1 AND account_id = $2", [event.routeKey, accountId]),
					);
					// ponytail: one conversations.info call per event and account; cache per channel if Slack rate limits bite.
					const channelName = event.fields.channel ? await channels.slack.channelName(accountId, `${event.routeKey}:${event.fields.channel}`) : undefined;
					const userName = event.fields.user && !event.fields.fromBot ? await channels.slack.userName(accountId, event.routeKey, event.fields.user) : undefined;
					return { owner: rows[0]?.owner_user_id ?? undefined, channelName, userName };
				},
				...(composition.events.githubApp ? { github: { webhookSecret: composition.events.githubApp.webhookSecret, appId: composition.events.githubApp.appId } } : {}),
				...(composition.events.appEventsSecret ? { appEventsSecret: composition.events.appEventsSecret } : {}),
				connectors: (accountId) => accountConnectors(connectors, composition.kek, accountId),
			},
			channelRoutes: {
				mailDomain: composition.channels.mailDomain,
				chatApps: channels.chatApps,
				imessage: channels.imessage,
				...(composition.channels.slack.clientId ? { slackInstallUrl: (accountId: string) => channels.slack.installUrl(accountId) } : {}),
			},
			...(channels.mail.sender
				? {
						sendMail: async (message: { to: string; subject: string; text: string }) => {
							await channels.mail.sender!.send({ ...message, from: `KnightCode Bots <signin@${channels.mail.domain}>` });
						},
					}
				: {}),
			channels: {
				routing: {
					database,
					judge,
					toBot: (link, inbound, options) =>
						channelToBot(pool, database, runner, link, inbound, options, {
							senders: channels.senders,
							appOrigin: composition.appOrigin,
							approvals: (link, decision) => answerFromChat(link.accountId, link.botId, decision),
						}),
					telegramNotice: async (chatId, text) => channels.telegram?.notice(chatId, text),
					slack: channels.senders.slack,
					slackChannelName: (accountId, externalChat) => channels.slack.channelName(accountId, externalChat),
					mailRoutines: (botId, mail) => dispatchEvent(routines, mailEvent(mail, botId)),
					files: { database, storage: composition.storage, kek: composition.kek },
				},
				...(channels.telegram ? { telegram: channels.telegram } : {}),
				...(composition.channels.slack.signingSecret ? { slackSigningSecret: composition.channels.slack.signingSecret } : {}),
				...(channels.inboundMailSecret ? { inboundMailSecret: channels.inboundMailSecret } : {}),
				...(composition.meetings?.provider
					? {
							meetings: {
								verify: composition.meetings.provider.verify,
								status: (event) =>
									meetingStatus(
										{
											database,
											files: { database, storage: composition.storage, kek: composition.kek },
											provider: composition.meetings!.provider!,
											wake: (accountId, botId, note, requestId) =>
												wakeRun(pool, runnerRef!, accountId, botId, { requestId, content: note, whenBusy: "followUp" }),
										},
										event,
									),
							},
						}
					: {}),
				chatApps: {
					routing: chatRouting,
					...(channels.whatsapp ? { whatsapp: channels.whatsapp } : {}),
					...(channels.teams ? { teams: channels.teams } : {}),
					...(channels.googleChat ? { googleChat: channels.googleChat } : {}),
					imessage: channels.imessage,
				},
				completeSlackInstall: async (query) => {
					const install = await channels.slack.completeInstall(query);
					if (install.outcome !== "installed") return install.outcome;
					// The workspace routes its events and DMs to the account; the app's token is kept with its credentials.
					await database.account(install.accountId, (sql) =>
						sql.query(
							"INSERT INTO slack_teams (team_id, account_id, owner_user_id) VALUES ($1, $2, $3) ON CONFLICT (team_id, account_id) DO UPDATE SET owner_user_id = excluded.owner_user_id",
							[install.team, install.accountId, install.ownerUserId ?? null],
						),
					);
					// The scopes granted say whether answers may go under each bot's name.
					await credentials(install.accountId).modify(`slack:${install.team}`, async () => ({ type: "api_key", key: install.token, ...(install.scope ? { scope: install.scope } : {}) }));
					return "installed";
				},
			},
			oauth: composition.oauth,
			appOrigin: composition.appOrigin,
			desktopOrigin: composition.desktopOrigin,
			devRoutes: composition.devRoutes,
			...(composition.devRoutes
				? {
						devSeed: (accountId: string, seed: FakeSeed) =>
							importSeed(
								{
									database,
									kek: composition.kek,
									devVaultOrigins: composition.devVaultOrigins,
									runner: () => runner,
								},
								accountId,
								seed,
							),
					}
				: {}),
			...(composition.webRoot ? { webRoot: composition.webRoot } : {}),
			stopBots: (accountId) => stopAccountBots(pool, runner, accountId),
			panels: { storage: composition.storage, ancestors: panelAncestors },
			...(composition.connectors.integration ? { integration: composition.connectors.integration } : {}),
		},
	});
	const server = await new Promise<Server>((resolve) => {
		const started = serve({ fetch: app.fetch, port: composition.port, hostname: "0.0.0.0" }, () => resolve(started as Server));
	});
	// Discord's gateway, once the runner its messages wake exists.
	const stopDiscord = channels.discord ? holdDiscordGateway(pool, channels.discord, chatRouting) : undefined;
	const hub = new SocketHub(composition.fanout);
	const socketTicket = (ticket: string) => verifyTicket(composition.sessionSecret, database, ticket, "socket");
	const handle = (principal: { accountId: string }, botId: string, frame: Parameters<typeof botFrame>[3]) => botFrame(work, principal, botId, frame);
	const open = async ({ accountId }: { accountId: string }, botId: string) => {
		const { rows } = await database.account(accountId, (sql) => sql.query("SELECT 1 FROM bots WHERE id = $1", [botId]));
		if (rows.length > 0) await runner.wake(botId, accountId);
	};
	const closeSockets = serveSockets(server, {
		screens,
		desktop: {
			pool,
			relay: desktop,
			verifyTicket: socketTicket,
			sessionLive: (accountId, sessionId) => sessionLive(database, accountId, sessionId),
		},
		bot: {
			pool,
			hub,
			// A bot's own socket is its owner's: another account's ticket is refused as if the bot did not exist.
			verifyTicket: async (ticket, botId) => {
				const principal = await socketTicket(ticket);
				if (!principal) return undefined;
				const { rows } = await database.account(principal.accountId, (sql) => sql.query("SELECT 1 FROM bots WHERE id = $1", [botId]));
				return rows.length > 0 ? principal : undefined;
			},
			handle,
			open,
		},
		ui: {
			pool,
			hub,
			verifyTicket: socketTicket,
			handle,
			open,
			isNotFound: (error) => error instanceof BotError && error.status === 404,
			presence: (principal) => ownerPresence({ pool, database, jobs: composition.jobs, ...push }, principal.accountId, true),
			groups: {
				view: async (principal, groupId) => {
					const group = await database.account(principal.accountId, (sql) => groupOf(sql, principal.accountId, groupId));
					return group && groupView(groupsConfig, principal.accountId, groupId, undefined, Number.MAX_SAFE_INTEGER);
				},
				submit: async (principal, groupId, text, attachments) => {
					// The files go with the message as they do in a bot's chat (named for the chat, small text files inline for the
					// members); images are named, since the members' models differ.
					const posted = attachments?.length
						? await withAttachedFiles(files, principal.accountId, text, attachments, false)
						: text;
					await runGroup(groupsConfig, principal.accountId, groupId, text, typeof posted === "string" ? posted : text);
				},
			},
		},
	});

	return {
		server,
		port: (server.address() as AddressInfo).port,
		runner,
		connectors: (accountId) => accountConnectors(connectors, composition.kek, accountId),
		nudges,
		async computerFile(accountId, botId, path) {
			const computer = await botComputer(computers, actions, { storage: composition.storage }, accountId, botId);
			try {
				const read = await computer.readFile(path);
				return "bytes" in read ? read.bytes : undefined;
			} finally {
				await computer.release();
			}
		},
		async computerFiles(accountId, botId) {
			const computer = await botComputer(computers, actions, { storage: composition.storage }, accountId, botId);
			try {
				const listed = await computer.env.listDir(computer.env.cwd, BACKGROUND_CONTEXT);
				return listed.ok
					? listed.value.filter((entry) => entry.kind === "file" && !entry.name.startsWith(".")).map((entry) => entry.name)
					: [];
			} finally {
				await computer.release();
			}
		},
		async stop() {
			stopDiscord?.();
			closeSockets();
			hub.close();
			signIns.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			// The current step of each bot finishes and is stored; another process takes the bot from there.
			await runner.drain();
		},
	};
}
