// A bot's chat: the identity pill that toggles the details pane, the transcript, and the composer, wired to the
// socket (send, stop, answer) and the API (approvals, reactions, files, cards).
import { getPrefs, usePref } from "../prefs.ts";
import { type Bot, type ConversationView, previewLine } from "@knightcode/bots-protocol";
import { ArrowDown, AtSign, CalendarClock, ChevronRight, Pause, Plug, Sparkles, Users } from "../icons/index.ts";
import { Button } from "../primitives/Button.tsx";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { BotAvatar, EMOJI_REACTIONS, threadState, useAvatarReaction, useMoment } from "../avatar/BotAvatar.tsx";
import type { AvatarState } from "../avatar/sequencer.ts";
import { useToast } from "../primitives/Toast.tsx";
import { PageStage } from "../pages/PageStage.tsx";
import { navigate, setQueryParam, useQueryParam } from "../shell/routes.ts";
import type { ThreadTarget } from "../state/socket.ts";
import { BOTS, INBOX, useBots, useConversation, useResource, useStore } from "../state/store.ts";
import { ChatHistory, type HistoryMessage } from "./ChatHistory.tsx";
import { Composer, type Draft, type Suggestion } from "./Composer.tsx";
import { ExchangeHeader, ExchangeSheet } from "./Exchange.tsx";
import { RoutineRunHeader, RoutineRunSheet } from "./RoutineRun.tsx";
import { confirmSpend } from "./spend.ts";
import type { ChatActions } from "./Message.tsx";
import { Transcript } from "./Transcript.tsx";
import { PinnedMenu, usePinAction, usePins } from "./PinnedMenu.tsx";
import { firstTasks } from "./BotIntro.tsx";
import { AnswerSend } from "./rich/AnswerCard.tsx";
import { ModelPicker, useModels } from "../bot/ModelPicker.tsx";

export interface ChatViewProps {
	bot: Bot;
	paneOpen: boolean;
}

/** The middle column for one bot. */
export function ChatView({ bot, paneOpen }: ChatViewProps) {
	const target = useMemo(() => ({ botId: bot.id }), [bot.id]);
	const view = useConversation(target);
	const [isTyping, onType] = useMoment();
	const [isUploading, setUploading] = useState(false);
	const [reaction, react] = useAvatarReaction();
	// A bot-to-bot row opened: the exchange covers the chat until it is closed.
	const exchange = useQueryParam("exchange");
	// A routine's run opened from its row: the run covers the chat the same way.
	const runId = useQueryParam("run");
	const run = runId ? view?.entries.find((entry) => entry.kind === "routine-run" && entry.id === runId) : undefined;
	const openRun = run?.kind === "routine-run" ? run : undefined;
	const { data: botList } = useBots();
	const bots = useMemo(() => new Map((botList?.bots ?? []).map((b) => [b.id, b])), [botList]);
	// The pill pops in when a chat opens, but not when an exchange closes: the exchange tail has already shrunk back
	// into this bot's pill, so it is the same pill (as in the reference). Stays set until another bot's chat opens.
	const quietPill = useRef<string | undefined>(undefined);
	if (exchange || runId) quietPill.current = bot.id;
	else if (quietPill.current !== bot.id) quietPill.current = undefined;
	// Waiting on the user outranks everything; then the user's upload, the bot's turn, and the user typing.
	const thread = threadState(view);
	const state =
		thread === "blocked" || thread === "waiting"
			? thread
			: isUploading
				? "uploading"
				: (thread ?? (isTyping ? "listening" : undefined));
	return (
		<>
			<header className="kb-toolbar" data-ref="toolbar">
				{exchange ? (
					<ExchangeHeader bot={bot} entryId={exchange} bots={bots} />
				) : runId ? (
					<RoutineRunHeader bot={bot} run={openRun} />
				) : (
					<div role="group" data-ref="chat-header" style={{ display: "flex", justifyContent: "center", minWidth: 0 }}>
						<span role="heading" aria-level={1} aria-label={bot.name} style={{ display: "flex", minWidth: 0 }}>
							<button
								// Keyed by bot: opening another chat mounts a new pill, which pops in (shell.css).
								key={bot.id}
								type="button"
								className="kb-identity kb-identity--details"
								data-quiet={quietPill.current === bot.id ? "" : undefined}
								aria-label="View conversation details"
								aria-expanded={paneOpen}
								data-ref="header-identity"
								onClick={() => navigate({ name: "bot", botId: bot.id, pane: paneOpen ? "closed" : "details" })}
							>
								<span className="kb-identity__avatar" data-ref="header-avatar" data-avatar-box="">
									<BotAvatar bot={bot} state={state} reaction={reaction} size={24} />
								</span>
								<span className="kb-identity__name" data-ref="header-name">
									{bot.name}
								</span>
								<span className="kb-identity__chevron" aria-hidden="true">
									<ChevronRight size={14} strokeWidth={2} />
								</span>
							</button>
							<PinnedMenu botId={bot.id} botName={bot.name} />
						</span>
					</div>
				)}
			</header>
			{/* Keyed by bot: a draft, its reply and its files never carry over to another conversation. */}
			<Thread
				key={bot.id}
				target={target}
				view={view}
				name={bot.name}
				botId={bot.id}
				onType={onType}
				onUploading={setUploading}
				onReact={react}
				cover={
					exchange ? (
						<ExchangeSheet botId={bot.id} entryId={exchange} bots={bots} />
					) : runId ? (
						<RoutineRunSheet botId={bot.id} run={openRun} bots={bots} />
					) : undefined
				}
			/>
		</>
	);
}

/** The transcript and composer of any thread; group chats reuse it. */
export function Thread({
	target,
	view,
	name,
	botId,
	below,
	tail,
	cover,
	onType,
	onUploading,
	onReact,
}: {
	target: ThreadTarget;
	view: ConversationView | undefined;
	name: string;
	botId?: string;
	/** Shown between the transcript and the composer. */
	below?: ReactNode;
	/** The transcript's last row while work goes on, instead of the bot's own (a group's). */
	tail?: ReactNode;
	/** Shown in place of the transcript and composer (an open bot exchange); the draft is kept underneath. */
	cover?: ReactNode;
	/** Called on every keystroke in the composer. */
	onType?: () => void;
	/** Called as attachments start and finish uploading. */
	onUploading?: (isUploading: boolean) => void;
	/** Called with how the bot takes something the user did (an approval, an answer, an emoji). */
	onReact?: (state: AvatarState) => void;
}) {
	const store = useStore();
	const toast = useToast();
	const { data } = useBots();
	const bots = useMemo(() => new Map((data?.bots ?? []).map((b) => [b.id, b])), [data]);
	const mentions = useMentions(botId);
	const { data: skillList } = useResource(`skills:${botId ?? "all"}`, (api) => api.listSkills({ botId }));
	const skills = useMemo<Suggestion[]>(
		() =>
			(skillList?.skills ?? []).map((s) => ({
				id: s.id,
				label: s.name,
				detail: s.description,
				kind: "Skill",
				icon: <Sparkles size={14} />,
				insert: `/${s.name}`,
			})),
		[skillList],
	);
	const [context, setContext] = useState<{
		replyTo?: { id: string; text: string };
		quote?: string;
		text?: string;
		nonce: number;
	}>();
	const entry = useQueryParam("entry");
	// Pins are a bot chat's own; a group chat has none.
	const pinIds = new Set(usePins(botId && "botId" in target ? botId : undefined).map((pin) => pin.entryId));
	const pin = usePinAction(botId && "botId" in target ? botId : undefined);
	// A page open over the chat (from a page card); the composer stays, so changes can be asked for while it shows.
	const openPage = useQueryParam("page");
	const [pageOpenedAt, setPageOpenedAt] = useState(0);
	useEffect(() => setPageOpenedAt(Date.now()), [openPage]);
	const transcript = useRef<HTMLDivElement>(null);
	const [historyOpen, setHistoryOpen] = useState(false);
	useEffect(() => setHistoryOpen(false), [botId]);
	const [atBottom, setAtBottom] = useState(true);
	const jumpToLatest = () =>
		transcript.current?.scrollTo({
			top: transcript.current.scrollHeight,
			behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
		});
	const refreshBots = () => store.reload(BOTS);
	// A paused bot's chat says so above the message box, where Resume is.
	const pausedBot = botId && bots.get(botId)?.paused ? bots.get(botId) : undefined;
	const resume = async (bot: Bot) => {
		await store.api.resumeBot({ botId: bot.id });
		refreshBots();
	};

	const actions: ChatActions = {
		answer: (entryId, value) => {
			store.socket.answer(target, entryId, value);
			onReact?.("approving");
		},
		connectApp: (appId) => navigate({ name: "connectors", appId }),
		answerApproval: async (approval, decision) => {
			// A purchase goes ahead only with the person's passkey over this exact action.
			let passkey: unknown;
			if (approval.action.spend && decision !== "deny") {
				passkey = await confirmSpend(approval);
				if (passkey === undefined) return toast({ text: "Purchase not approved: the passkey check did not finish." });
			}
			const result = await store.api.answerApproval({
				id: approval.id,
				decision,
				...(passkey === undefined ? {} : { passkey }),
			});
			store.reload(INBOX);
			refreshBots();
			if (result.result === "expired") toast({ text: "That approval expired. Ask the bot to try again." });
			else if (result.result === "changed") toast({ text: "The action changed, so this approval no longer applies." });
			else if (result.result === "full")
				toast({
					text: "Your Always allow list is full (200 rules). Remove some in Settings, Approvals, or choose Allow for just this once.",
				});
			else if (decision !== "deny") onReact?.("approving");
		},
		botName: (id) => bots.get(id)?.name ?? name,
		openApprovalSettings: () => navigate({ name: "settings", section: "approvals" }),
		takeControl: (entryId) =>
			botId && navigate(`/bots/${encodeURIComponent(botId)}/computer?control=1&handoff=${encodeURIComponent(entryId)}`),
		openComputer: () => botId && navigate(`/bots/${encodeURIComponent(botId)}/computer`),
		prepared: {
			load: (id) => store.api.getPrepared({ id }),
			control: async (id, action, minutes) => {
				const work = await store.api.controlPrepared({ id, action, ...(minutes !== undefined ? { minutes } : {}) });
				store.reload(INBOX);
				return work;
			},
		},
		undoSettings: (entryId) => botId && void store.api.undoSettingsChange({ botId, entryId }).then(refreshBots),
		saveSkillDraft: (entryId, draft) =>
			botId &&
			void store.api.saveSkillDraft({ botId, entryId, ...draft }).then(() => {
				toast({ text: `Saved the skill "${draft.name}"` });
				onReact?.("proud");
			}),
		discardSkillDraft: (entryId) => botId && void store.api.discardSkillDraft({ botId, entryId }),
		answerSecret: (entryId, value, once) =>
			botId && void store.api.answerSecretRequest({ botId, entryId, value, ...(once ? { once } : {}) }),
		runSetup: (skill) => store.socket.submit(target, `/${skill}`),
		stopCoding: (runId) => botId && void store.api.stopCodingRun({ botId, runId }),
		testSkillDraft: (draft) => store.socket.submit(target, `Run these steps once, as a test:\n\n${draft.content}`),
		addDraftToRoutine: (draft) =>
			botId && navigate(`/bots/${encodeURIComponent(botId)}/routines/new?skill=${encodeURIComponent(draft.name)}`),
		appAction: async (entryId, action) => {
			if (!botId) throw new Error("This panel is not in a bot's chat.");
			const answer = await store.api.appAction({ botId, entryId, action });
			if (answer.approval) toast({ text: "The panel asked to run a tool. Approve it in the chat." });
		},
		panelUrl: async (entryId) => {
			if (!botId) throw new Error("This panel is not in a bot's chat.");
			return store.api.getPanelUrl({ botId, entryId });
		},
		react: (entryId, emoji) => {
			const felt = EMOJI_REACTIONS[emoji];
			if (felt) onReact?.(felt);
			if ("botId" in target) void store.api.react({ botId: target.botId, entryId, emoji });
			else void store.api.reactInGroup({ groupId: target.groupId, entryId, emoji });
		},
		reply: (entry) => setContext({ replyTo: { id: entry.id, text: previewLine(entry.text, 300) }, nonce: Date.now() }),
		quote: (text) => setContext({ quote: text.slice(0, 500), nonce: Date.now() }),
		draft: (text) => setContext({ text, nonce: Date.now() }),
		...("botId" in target ? { retry: (entryId: string) => store.socket.retry(target, entryId) } : {}),
		...(pin
			? {
					pin: (message, pinned) => {
						void pin(message, pinned).then(() => toast({ text: pinned ? "Pinned" : "Unpinned" }));
					},
					pinned: (entryId) => pinIds.has(entryId),
				}
			: {}),
	};

	const send = async (text: string, draft: Draft) => {
		if (draft.files.length > 0) onUploading?.(true);
		const attachments = await Promise.all(
			draft.files.map(
				async (file) =>
					(
						await store.api.uploadFile({
							name: file.name,
							mime: file.type || "application/octet-stream",
							kind: "attachment",
							botId,
							data: await toBase64(file),
						})
					).id,
			),
		).finally(() => onUploading?.(false));
		const id = store.socket.submit(target, text, {
			attachments: attachments.length ? attachments : undefined,
			replyTo: draft.replyTo?.id,
			quote: draft.quote,
		});
		// The server writes the message only after recalling memory (seconds); it shows here until then.
		if (text)
			setPending((p) => ({
				after: p ? p.after : sent.at(-1)?.id,
				rows: [...(p?.rows ?? []), { id, text, at: Date.now() }],
			}));
	};

	const streamReplies = usePref("streamReplies");
	// The bot's model beside Send, in a chat with one bot, when the owner turned it on in Settings.
	const modelInComposer = usePref("modelInComposer");
	const chatBot = botId ? bots.get(botId) : undefined;
	const composerModel =
		modelInComposer && chatBot ? (
			<ModelPicker
				thinking
				value={chatBot.model}
				dataRef="composer-model"
				onChange={(model) => {
					if (!model) return;
					void store.api
						.updateBot({ botId: chatBot.id, model })
						.then(refreshBots)
						.catch(() => toast({ text: "The model did not change. Try again." }));
				}}
			/>
		) : undefined;
	const sent: HistoryMessage[] = (view?.entries ?? []).flatMap((e) =>
		e.kind === "message" && e.role === "user" ? [{ id: e.id, text: e.text }] : [],
	);
	// Sent messages the server has not written yet: the nth new user message in the view confirms the nth one sent.
	const [pending, setPending] = useState<PendingSends>();
	const unconfirmed = pending ? unconfirmedSends(sent, pending) : [];
	useEffect(() => {
		if (pending && unconfirmed.length === 0) setPending(undefined);
	}, [pending, unconfirmed.length]);
	// A refused message never arrives.
	useEffect(() => store.socket.onError(() => setPending(undefined)), [store]);
	const shown: ConversationView | undefined =
		view && unconfirmed.length
			? {
					...view,
					entries: [
						...view.entries,
						...unconfirmed.map((row) => ({
							kind: "message" as const,
							id: `pending:${row.id}`,
							role: "user" as const,
							text: row.text,
							createdAt: row.at,
						})),
					],
				}
			: view;
	return (
		<>
			{cover}
			{/* Under a cover: kept as it was (scroll, draft), out of reach until the cover closes. */}
			<div inert={cover !== undefined} style={{ display: "contents" }}>
				{openPage ? (
					<PageStage pageId={openPage} onClose={() => setQueryParam("page", null)} />
				) : (
					// A card's chosen option goes as the owner's reply, as if typed.
					<AnswerSend.Provider value={(text) => void send(text, { files: [] })}>
						<Transcript
							view={streamReplies || !shown ? shown : withoutStreaming(shown)}
							bots={bots}
							botId={botId}
							botName={name}
							actions={actions}
							focus={entry}
							tail={
								tail ?? (
									<Working
										view={view}
										bot={botId ? bots.get(botId) : undefined}
										onStop={() => store.socket.stop(target)}
									/>
								)
							}
							scrollerRef={transcript}
							onAtBottom={setAtBottom}
						/>
					</AnswerSend.Provider>
				)}
				{!openPage && (
					<ChatHistory
						open={historyOpen}
						messages={sent}
						scroller={transcript}
						color={botId ? bots.get(botId)?.avatar.color : undefined}
						onClose={() => setHistoryOpen(false)}
					/>
				)}
				{below}
				<Composer
					placeholder={`Message ${name}`}
					running={view?.running ?? false}
					onSend={(text, draft) => void send(text, draft)}
					onStop={() => store.socket.stop(target)}
					blocked={pausedBot !== undefined}
					model={composerModel}
					mentions={mentions}
					skills={skills}
					context={context}
					shareFor={botId}
					history={
						openPage ? undefined : { open: historyOpen, count: sent.length, onToggle: () => setHistoryOpen((o) => !o) }
					}
					onTeach={botId ? () => navigate(`/bots/${encodeURIComponent(botId)}/computer?teach=1`) : undefined}
					suggestions={
						"botId" in target && botId && view && view.entries.length === 0 && bots.get(botId)
							? firstTasks(bots.get(botId)!)
							: undefined
					}
					onType={onType}
					above={
						pausedBot ? (
							<PausedBar bot={pausedBot} onResume={() => void resume(pausedBot)} />
						) : openPage ? (
							<PageActivity view={view} since={pageOpenedAt} bot={botId ? bots.get(botId) : undefined} />
						) : atBottom ? undefined : (
							<button
								type="button"
								className="kb-jump"
								aria-label="Jump to latest"
								data-ref="jump-to-latest"
								onClick={jumpToLatest}
							>
								<ArrowDown size={18} strokeWidth={2} />
							</button>
						)
					}
				/>
			</div>
		</>
	);
}

/** A paused bot takes no work: the line says so above the message box, with Resume. */
function PausedBar({ bot, onResume }: { bot: Bot; onResume: () => void }) {
	return (
		<div className="kb-page-activity kb-page-activity--status" role="status" data-ref="paused-bar">
			<Pause size={16} />
			<span className="kb-page-activity__text" style={{ flex: 1 }}>
				{bot.name} is paused. Nothing new starts until you resume it.
			</span>
			<Button size="sm" variant="primary" onClick={onResume}>
				Resume
			</Button>
		</div>
	);
}

/** The view with the reply still being written left out: it shows once it is whole. */
function withoutStreaming(view: ConversationView): ConversationView {
	return { ...view, entries: view.entries.filter((entry) => !(entry.kind === "message" && entry.streaming)) };
}

/** While a page is open: what the bot is doing, then its latest reply, in one line above the composer. */
function PageActivity({ view, since, bot }: { view: ConversationView | undefined; since: number; bot?: Bot }) {
	const latest = view?.entries.findLast(
		(entry) => entry.kind === "message" && entry.role === "assistant" && (entry.streaming || entry.createdAt >= since),
	);
	// One plain line, as the sidebar shows it: no Markdown marks.
	const text = latest?.kind === "message" ? previewLine(latest.text, 500) : "";
	if (!view?.running && !text) return null;
	return (
		// Pressing it closes the page, back to the chat where the whole reply is.
		<button
			type="button"
			className="kb-page-activity"
			aria-live="polite"
			title="Show in chat"
			data-ref="page-activity"
			onClick={() => setQueryParam("page", null)}
		>
			{bot && (
				<span className="kb-page-activity__avatar" data-avatar-box="">
					<BotAvatar bot={bot} state={threadState(view)} size={20} />
				</span>
			)}
			<span className={`kb-page-activity__text${!text ? " kb-shimmer" : ""}`}>
				{text || `${bot?.name ?? "The bot"} is working on it`}
			</span>
		</button>
	);
}

/** What the reference says before there is anything to name; one is drawn per run. */
const THINKING = ["Thinking it through", "Mulling it over", "Putting it together"];
const pickThinking = () => THINKING[Math.floor(Math.random() * THINKING.length)]!;

/**
 * `text`, but each value stays at least `hold` ms so quick tool calls don't flicker; the newest one waits its turn.
 * While not `live` (nothing on screen) it follows at once, so a new run never opens on the last run's words.
 */
function useHeldText(text: string, live: boolean, hold = 1200): string {
	const [shown, setShown] = useState(text);
	const since = useRef(performance.now());
	if (!live && shown !== text) setShown(text);
	useEffect(() => {
		if (text === shown) return;
		const timer = setTimeout(
			() => {
				since.current = performance.now();
				setShown(text);
			},
			Math.max(0, since.current + hold - performance.now()),
		);
		return () => clearTimeout(timer);
	}, [text, shown, hold]);
	return shown;
}

/** How long a run may go without a word, a step or a status from the model before the chat says so. */
export const SLOW_START_MS = 20_000;

/**
 * Whether the run going now has had nothing from the model for SLOW_START_MS: no reply, no step, no status. Whatever
 * arrives ends it; a new run starts the count again.
 */
function useSlowStart(view: ConversationView | undefined): boolean {
	const running = view?.running ?? false;
	const startedAt = useRef<number | undefined>(undefined);
	const seen = useRef(0);
	if (!running) startedAt.current = undefined;
	else if (startedAt.current === undefined) {
		startedAt.current = Date.now();
		seen.current = view?.entries.length ?? 0;
	}
	// Anything after the run began that is not the owner's own message is the model at work.
	const answered =
		Boolean(view?.activity) ||
		(view?.entries ?? []).slice(seen.current).some((entry) => !(entry.kind === "message" && entry.role === "user"));
	const [slow, setSlow] = useState(false);
	useEffect(() => {
		if (!running || answered) {
			setSlow(false);
			return;
		}
		const timer = setTimeout(() => setSlow(true), Math.max(0, startedAt.current! + SLOW_START_MS - Date.now()));
		return () => clearTimeout(timer);
	}, [running, answered]);
	return running && !answered && slow;
}

/** While the bot works and its reply has not started streaming (tools, the computer): its avatar and what it is doing. */
function Working({ view, bot, onStop }: { view: ConversationView | undefined; bot?: Bot; onStop?: () => void }) {
	const last = view?.entries.at(-1);
	const running = view?.running ?? false;
	const slow = useSlowStart(view);
	const models = useModels();
	const model = bot?.model
		? (models.find((option) => option.provider === bot.model!.provider && option.modelId === bot.model!.modelId)
				?.name ?? bot.model.modelId)
		: "The model";
	// One phrase per run, drawn while idle so the next run opens on it.
	const [thinking, setThinking] = useState(pickThinking);
	useEffect(() => {
		if (!running) setThinking(pickThinking());
	}, [running]);
	// The status the bot set, else what its tool is doing, else thinking (the reference's phrases). Between tool
	// calls the last named activity stays, so the line doesn't flip back to thinking after every call.
	const named = useRef<string | undefined>(undefined);
	if (!running) named.current = undefined;
	else if (view?.activity) named.current = view.activity;
	const label = useHeldText(named.current ?? thinking, running);
	if (!view?.running || (last?.kind === "message" && last.streaming && getPrefs().streamReplies)) return null;
	// A routine's run already says this on its row, with its dots; a later step ("Reading the diff") still shows here.
	if (last?.kind === "routine-run" && last.status === "running" && last.label === label) return null;
	// The face at work beside the words, not the thinking dots: the words already say it is thinking.
	const state = threadState(view);
	return (
		<>
			<div className="kb-activity-mark" role="status" data-ref="working">
				{bot && (
					<span className="kb-activity-mark__avatar" data-avatar-box="">
						<BotAvatar bot={bot} state={state === "thinking" || state === undefined ? "working" : state} size={28} />
					</span>
				)}
				<span className="kb-activity-mark__label kb-shimmer">{label}</span>
			</div>
			{slow && (
				<div className="kb-slow-start" role="status" data-ref="slow-start">
					<span>{model} hasn't started answering. It may be busy.</span>
					<span className="kb-slow-start__actions">
						{onStop && (
							<Button size="sm" variant="secondary" onClick={onStop}>
								Stop
							</Button>
						)}
						{bot && (
							<Button
								size="sm"
								variant="secondary"
								onClick={() => navigate(`/bots/${encodeURIComponent(bot.id)}/settings`)}
							>
								Change model
							</Button>
						)}
					</span>
				</div>
			)}
		</>
	);
}

/** Everything "@" can name: the user's other bots, group chats, routines and connected apps. */
function useMentions(currentBot: string | undefined): Suggestion[] {
	const { data } = useBots();
	const { data: routines } = useResource("routines:all", (api) => api.listRoutines({}));
	const { data: catalog } = useResource("catalog", (api) => api.listCatalog({}));
	return useMemo(() => {
		const list: Suggestion[] = [];
		for (const bot of data?.bots ?? [])
			if (bot.id !== currentBot && !bot.archived)
				list.push({
					id: `bot:${bot.id}`,
					label: bot.name,
					detail: bot.purpose,
					kind: "Bot",
					icon: <BotAvatar bot={bot} size={16} />,
					insert: `@${bot.name}`,
				});
		for (const group of data?.groups ?? [])
			list.push({
				id: `group:${group.id}`,
				label: group.name,
				detail: `${group.memberIds.length} bots`,
				kind: "Group",
				icon: <Users size={14} />,
				insert: `@${group.name}`,
			});
		for (const routine of routines?.routines ?? [])
			if (routine.botId === currentBot)
				list.push({
					id: `routine:${routine.id}`,
					label: routine.name,
					detail: routine.active ? "on" : "paused",
					kind: "Routine",
					icon: <CalendarClock size={14} />,
					insert: `@${routine.name}`,
				});
		for (const app of catalog?.entries ?? [])
			if (app.connection)
				list.push({
					id: `app:${app.id}`,
					label: app.name,
					detail: app.connection.status === "connected" ? "connected" : "needs auth",
					kind: "App",
					icon: <Plug size={14} />,
					insert: `@${app.name}`,
				});
		if (list.length === 0)
			list.push({ id: "none", label: "everyone", kind: "Everyone", icon: <AtSign size={14} />, insert: "@everyone" });
		return list;
	}, [data, routines, catalog, currentBot]);
}

async function toBase64(file: File): Promise<string> {
	const bytes = new Uint8Array(await file.arrayBuffer());
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
}

/** Messages sent from this screen that the view has not shown yet; `after` is the last user message when they were sent. */
export type PendingSends = { after?: string; rows: { id: string; text: string; at: number }[] };

/**
 * The sends the view has not confirmed. New user messages are the ones after `after` (a long chat's view is a window,
 * so counting all user messages would stall when old ones leave it); the nth new one confirms the nth send. If `after`
 * has left the window, every message in it is new.
 */
export function unconfirmedSends(sent: readonly { id: string }[], pending: PendingSends): PendingSends["rows"] {
	const at = pending.after === undefined ? -1 : sent.findIndex((message) => message.id === pending.after);
	const arrived = pending.after !== undefined && at < 0 ? sent.length : sent.length - (at + 1);
	return pending.rows.slice(arrived);
}
