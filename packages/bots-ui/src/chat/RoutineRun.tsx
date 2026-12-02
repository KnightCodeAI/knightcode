// A routine's run in the chat. Nobody typed it, so it is never a bubble of the owner's: it is one short centered row,
// as a message between bots is: "Routine ·", the routine's pill in its colour with the logo of what started the run in
// it, then a few words ("Routine · [mail] Inbox triage  New email"). What happened is not in the chat: the row opens the run over the chat,
// read-only: the event as it arrived, the instruction, and the bot's words. Quiet runs of one routine in a row fold
// into one line. Approvals the run needs stay in the chat as cards.
import type {
	Bot,
	CatalogEntry,
	Entry,
	RoutineColor,
	RoutineRunEntry,
	RoutineRunSource,
} from "@knightcode/bots-protocol";
import { type CSSProperties, type ReactNode, useEffect, useMemo, useState } from "react";
import { AppTile } from "../connectors/Catalog.tsx";
import {
	CalendarClock,
	ChevronDown,
	ChevronRight,
	CircleAlert,
	Mail,
	Play,
	SquarePen,
	Webhook,
	Zap,
} from "../icons/index.ts";
import { Button } from "../primitives/Button.tsx";
import { routineColor } from "../routines/RoutineCalendar.tsx";
import { navigate, setQueryParam } from "../shell/routes.ts";
import { useResource } from "../state/store.ts";
import { PeerAvatar } from "./BotMessageRow.tsx";
import { formatStamp, formatTime, layoutEntries } from "./layout.ts";
import { type ChatActions, Message } from "./Message.tsx";

/** Each source as the run's sheet names its sender. */
const SOURCE_NAMES: Record<RoutineRunSource, string> = {
	schedule: "Schedule",
	reminder: "Reminder",
	email: "Email",
	webhook: "Webhook",
	slack: "Slack",
	github: "GitHub",
	app: "App event",
	test: "Test run",
};

const paint = (color: RoutineColor) => ({ "--kb-routine": `var(--kb-routine-${color})` }) as CSSProperties;

/** Routines the list was read again for, because a run named one it did not hold. */
const reloadedFor = new Set<string>();

/** The routine a run belongs to and its colour; a run from before runs named their routine is found by its name. */
export function useRunRoutine(run: Pick<RoutineRunEntry, "routineId" | "name">, botId: string | undefined) {
	const { data, reload } = useResource("routines:all", (api) => api.listRoutines({}));
	const routines = data?.routines ?? [];
	const routine =
		routines.find((candidate) => candidate.id === run.routineId) ??
		routines.find((candidate) => candidate.name === run.name && (!botId || candidate.botId === botId));
	// A routine made after the list was read (a bot set a reminder, say) runs with the default colour until the list
	// knows it: read it again, once per routine, so a deleted routine does not read it on every render.
	const missing = data !== undefined && run.routineId !== undefined && routine === undefined;
	useEffect(() => {
		if (!missing || reloadedFor.has(run.routineId!)) return;
		reloadedFor.add(run.routineId!);
		reload();
	}, [missing, run.routineId, reload]);
	return {
		routine,
		color: routineColor(
			routine,
			routines.map((candidate) => candidate.id),
		),
	};
}

/** The catalog app for a source key ("slack", "github", an app id), for its logo. */
function useApp(key: string | undefined): Pick<CatalogEntry, "name" | "icon"> | undefined {
	const { data } = useResource("catalog", (api) => api.listCatalog({}));
	if (!key) return undefined;
	const wanted = key.toLowerCase();
	return data?.entries.find((entry) => {
		const id = entry.id.toLowerCase();
		return id === wanted || id.endsWith(`:${wanted}`) || entry.name.toLowerCase() === wanted;
	});
}

/** What started the run, as a mark: the app's logo where there is one, else its kind's icon. */
export function RunSource({ run, size = 14 }: { run: Pick<RoutineRunEntry, "source" | "appId">; size?: number }) {
	// Slack and GitHub draw their own marks (crisp, and never a failed image); an app event takes the app's logo.
	const app = useApp(run.source === "app" ? run.appId : undefined);
	if (app?.icon) return <AppTile entry={app} size={size} />;
	const box = (icon: ReactNode) => (
		<span className="kb-run-source" data-source={run.source} style={{ width: size, height: size }} aria-hidden>
			{icon}
		</span>
	);
	// Line icons at the marks' full size, so a reminder's calendar weighs what GitHub's mark does beside it.
	const glyph = size;
	switch (run.source) {
		case "slack":
			return box(<SlackMark size={size} />);
		case "github":
			return box(<GithubMark size={size} />);
		case "email":
			return box(<Mail size={glyph} />);
		case "webhook":
			return box(<Webhook size={glyph} />);
		case "app":
			return app ? <AppTile entry={app} size={size} /> : box(<Zap size={glyph} />);
		case "test":
			return box(<Play size={glyph} />);
		default:
			return box(<CalendarClock size={glyph} />);
	}
}

/** The row for a run, or for several quiet runs of one routine in a row. */
export function RoutineRunRow({ runs, botId }: { runs: readonly RoutineRunEntry[]; botId?: string }) {
	const first = runs[0]!;
	const { color } = useRunRoutine(first, botId);
	const [open, setOpen] = useState(false);
	if (runs.length > 1)
		return (
			<div className="kb-run-group" data-ref="routine-run-group" style={paint(color)}>
				<button
					type="button"
					className="kb-run-row"
					data-status="quiet"
					aria-expanded={open}
					onClick={() => setOpen((shown) => !shown)}
				>
					<span className="kb-run-row__line">
						<RunKind />
						<RoutineName run={first} />
						<span className="kb-run-row__title">{runs.length} runs, nothing new</span>
						{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
					</span>
				</button>
				{open && (
					<ul className="kb-run-group__list">
						{runs.map((run) => (
							<li key={run.id}>
								<button type="button" className="kb-run-group__item" onClick={() => openRun(run.id)}>
									<RunSource run={run} size={14} />
									<span className="kb-run-group__title">{run.label ?? runLabel(run)}</span>
									<time dateTime={new Date(run.createdAt).toISOString()}>{formatTime(run.createdAt)}</time>
								</button>
							</li>
						))}
					</ul>
				)}
			</div>
		);
	return (
		<div className="kb-run" style={paint(color)}>
			<button
				type="button"
				className="kb-run-row"
				data-ref="routine-run"
				data-status={first.status}
				aria-label={`${first.name}: ${first.label ?? first.title}. Open the run`}
				onClick={() => openRun(first.id)}
			>
				<span className="kb-run-row__line">
					<RunKind />
					<RoutineName run={first} />
					<span className="kb-run-row__title">{first.label ?? runLabel(first)}</span>
					<RunState status={first.status} />
					<ChevronRight size={12} className="kb-run-row__chevron" />
				</span>
			</button>
		</div>
	);
}

/**
 * What started a run in a few words ("New email", "Slack mention", "PR #13 opened"), for its row until the bot names
 * the run itself ("Reviewing PR #13"); the whole story ("Received an email from ada@…") is in the run it opens.
 */
export function runLabel(run: Pick<RoutineRunEntry, "source" | "title">): string {
	switch (run.source) {
		case "email":
			return "New email";
		case "webhook":
			return "Webhook received";
		case "slack":
			return / mentioned it/.test(run.title)
				? "Slack mention"
				: / reacted/.test(run.title)
					? "Slack reaction"
					: "New Slack message";
		case "github": {
			// "PR #12 opened in ada/site" reads "PR #12 opened".
			const label = run.title.replace(/ in \S+$/, "");
			return label.split(" ").length <= 5 ? label : "GitHub event";
		}
		case "app":
			return "App event";
		case "schedule":
			return run.title.includes("late") ? "Scheduled run, late" : "Scheduled run";
		case "reminder":
			return "Reminder";
		case "test":
			return "Test run";
	}
}

/** "Routine ·", so the row reads as a routine's run at a glance and never as something the owner sent. */
function RunKind() {
	return (
		<span className="kb-run-row__kind">
			Routine<span aria-hidden>{"\u00a0·"}</span>
		</span>
	);
}

/** The routine's name in a pill in its colour, with the logo of what started the run (GitHub, Slack, mail, a reminder's clock). */
function RoutineName({ run }: { run: Pick<RoutineRunEntry, "name" | "source" | "appId"> }) {
	return (
		<span className="kb-run-row__routine">
			<RunSource run={run} size={13} />
			<span className="kb-run-row__name">{run.name}</span>
		</span>
	);
}

/** Running (dots), nothing new or failed; a run that answered says nothing more. */
function RunState({ status }: { status: RoutineRunEntry["status"] }) {
	if (status === "running")
		return (
			<span className="kb-typing kb-run-row__typing" aria-label="Running">
				<span />
				<span />
				<span />
			</span>
		);
	if (status === "quiet") return <span className="kb-run-row__state">{"· nothing new"}</span>;
	if (status === "failed")
		return (
			<span className="kb-run-row__state" data-state="failed">
				<CircleAlert size={12} /> failed
			</span>
		);
	return null;
}

const openRun = (id: string) => setQueryParam("run", id);

/** The header while a run is open: the bot, then the routine in its colour with the logo of what started the run. */
export function RoutineRunHeader({ bot, run }: { bot: Bot; run: RoutineRunEntry | undefined }) {
	const { color } = useRunRoutine(run ?? { name: "" }, bot.id);
	return (
		<div role="group" data-ref="chat-header" style={{ display: "flex", justifyContent: "center", minWidth: 0 }}>
			<div
				role="heading"
				aria-level={2}
				aria-label={run ? `${bot.name}, routine ${run.name}` : bot.name}
				className="kb-identity kb-exchange-head"
				data-ref="run-header"
			>
				<span className="kb-exchange-head__participant">
					<PeerAvatar bot={bot} size={24} />
					<span className="kb-identity__name">{bot.name}</span>
				</span>
				{run && (
					<span className="kb-exchange-head__tail">
						<span className="kb-exchange-head__tail-inner">
							<span className="kb-exchange-head__arrow" aria-hidden="true">
								<ChevronRight size={14} strokeWidth={2} />
							</span>
							<span className="kb-exchange-head__participant kb-run-head" style={paint(color)}>
								<RunSource run={run} size={16} />
								<span className="kb-identity__name" title={run.name}>
									{run.name}
								</span>
							</span>
						</span>
					</span>
				)}
			</div>
		</div>
	);
}

/** Read only: nothing in the sheet acts. */
const NO_ACTIONS = {} as ChatActions;

/** The run over the chat: what started it, the instruction, the bot's words. Escape or Close closes it. */
export function RoutineRunSheet({
	botId,
	run,
	bots,
}: {
	botId: string;
	run: RoutineRunEntry | undefined;
	bots: ReadonlyMap<string, Bot>;
}) {
	const { routine } = useRunRoutine(run ?? { name: "" }, botId);
	const [closing, setClosing] = useState(false);
	const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
	const close = () => (reducedMotion ? setQueryParam("run", null) : setClosing(true));
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => event.key === "Escape" && close();
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	});
	const rows = useMemo(
		() =>
			layoutEntries(
				(run?.messages ?? []).map((message): Entry => ({
					kind: "message",
					id: `run-${message.id}`,
					role: "assistant",
					text: message.text,
					createdAt: message.createdAt,
					...(message.streaming ? { streaming: true } : {}),
				})),
			).filter((row) => row.kind === "entry"),
		[run],
	);
	return (
		<section
			className="kb-exchange-sheet kb-run-sheet"
			aria-label="Routine run"
			data-closing={closing ? "" : undefined}
			data-ref="run-sheet"
			onAnimationEnd={(event) => closing && event.target === event.currentTarget && setQueryParam("run", null)}
		>
			<div className="kb-transcript kb-exchange-sheet__messages" role="log" aria-label="Routine run transcript">
				<div className="kb-transcript__inner">
					{!run ? (
						<p className="kb-exchange-sheet__empty">This run is no longer in the chat</p>
					) : (
						<>
							<div className="kb-entry">
								<div className="kb-day">
									<time dateTime={new Date(run.createdAt).toISOString()}>{formatStamp(run.createdAt)}</time>
								</div>
							</div>
							<RunEvent run={run} />
							{run.prompt && <RunPrompt prompt={run.prompt} />}
							{rows.map((row) =>
								row.kind === "entry" ? (
									<Message
										key={row.key}
										entry={row.entry}
										place={row.place}
										bots={bots}
										botId={botId}
										actions={NO_ACTIONS}
										readOnly
									/>
								) : null,
							)}
							<RunEnd run={run} />
						</>
					)}
				</div>
			</div>
			<div className="kb-exchange-sheet__fade" aria-hidden="true" />
			<div className="kb-exchange-sheet__footer kb-run-sheet__footer">
				{routine && (
					<Button
						variant="secondary"
						onClick={() =>
							navigate(`/bots/${encodeURIComponent(routine.botId)}/routines/${encodeURIComponent(routine.id)}`)
						}
					>
						<SquarePen size={14} /> Open routine
					</Button>
				)}
				<Button className="kb-exchange-sheet__close" onClick={close}>
					Close
				</Button>
			</div>
		</section>
	);
}

/** What started the run: the event as its sender sent it, or a line for a schedule, a reminder or a Test run. */
function RunEvent({ run }: { run: RoutineRunEntry }) {
	if (!run.event)
		return (
			<div className="kb-entry">
				<div className="kb-event kb-run-sheet__start">
					<RunSource run={run} size={16} />
					<span className="kb-event__label">
						{run.title} · {formatTime(run.createdAt)}
					</span>
				</div>
			</div>
		);
	return (
		<div className="kb-entry" data-ref="run-event">
			<div className="kb-run-event" data-source={run.source}>
				<div className="kb-run-event__head">
					<RunSource run={run} size={20} />
					<span className="kb-run-event__sender">{SOURCE_NAMES[run.source]}</span>
					<span className="kb-run-event__title">{run.title}</span>
				</div>
				<EventBody run={run} />
			</div>
		</div>
	);
}

/** Longer than this, the body opens on "Show all". */
const CLAMP = 700;

/** The event's words, laid out for its kind: an email's subject over its text, a webhook's JSON formatted. */
function EventBody({ run }: { run: RoutineRunEntry }) {
	const [all, setAll] = useState(false);
	const parts = eventParts(run);
	const long = parts.body.length > CLAMP;
	const body = long && !all ? `${parts.body.slice(0, CLAMP).trimEnd()}…` : parts.body;
	return (
		<>
			{parts.subject && <p className="kb-run-event__subject">{parts.subject}</p>}
			{body &&
				(parts.code ? <pre className="kb-run-event__code">{body}</pre> : <p className="kb-run-event__body">{body}</p>)}
			{long && (
				<button type="button" className="kb-run-event__more" onClick={() => setAll((shown) => !shown)}>
					{all ? "Show less" : "Show all"}
				</button>
			)}
		</>
	);
}

/** An event's subject (an email's) and body, and whether the body is code (a webhook's JSON). */
export function eventParts(run: Pick<RoutineRunEntry, "source" | "event">): {
	subject?: string;
	body: string;
	code?: boolean;
} {
	const text = run.event ?? "";
	if (run.source === "email") {
		const subject = /^Subject: (.*)$/m.exec(text)?.[1];
		const blank = text.indexOf("\n\n");
		return { ...(subject ? { subject } : {}), body: (blank >= 0 ? text.slice(blank + 2) : text).trim() };
	}
	if (run.source === "webhook") {
		try {
			return { body: JSON.stringify(JSON.parse(text), null, 2), code: true };
		} catch {
			return { body: text };
		}
	}
	// A GitHub event: the pull request's or issue's title over what was written (the comment, review or description).
	if (run.source === "github") {
		const field = (name: string) => new RegExp(`^${name}: (.+)$`, "m").exec(text)?.[1];
		const number = field("number");
		const title = field("title");
		// What was written runs from its label to the next label or the end.
		const written =
			/^(?:comment|review|description):\n([\s\S]*?)(?=\n(?:url|description|review|comment):|(?![\s\S]))/m.exec(
				text,
			)?.[1];
		const url = field("url");
		if (title)
			return {
				subject: number ? `#${number} ${title}` : title,
				body: [written?.trim(), url].filter(Boolean).join("\n\n"),
			};
		return { body: text };
	}
	// A post or an app's event: its first line is the title the row already shows.
	if (run.source === "slack") return { body: text.split("\n").slice(1).join("\n").trim() };
	return { body: text };
}

/** The routine's instruction as it ran, a few lines until opened. */
function RunPrompt({ prompt }: { prompt: string }) {
	const [all, setAll] = useState(false);
	return (
		<div className="kb-entry">
			<div className="kb-run-prompt" data-open={all ? "" : undefined}>
				<span className="kb-run-prompt__label">Its instruction</span>
				<button type="button" className="kb-run-prompt__text" onClick={() => setAll((shown) => !shown)}>
					{prompt}
				</button>
			</div>
		</div>
	);
}

/** How the run ended, when its words do not say: still running, nothing new, failed, or no answer. */
function RunEnd({ run }: { run: RoutineRunEntry }) {
	const text =
		run.status === "running"
			? undefined
			: run.status === "quiet"
				? "Nothing new: this run found nothing you need to hear, so it stayed quiet."
				: run.status === "failed"
					? "This run could not finish its task."
					: run.joined
						? // Handed to the work under way: that turn's answer, in the chat, is its answer too.
							"It joined the work under way; its answer is in the chat."
						: run.messages.length === 0
							? // Stopped, or the model gave no answer (the chat says why).
								"This run ended without an answer."
							: undefined;
	if (run.status === "running" && !run.messages.some((message) => message.streaming))
		return (
			<div className="kb-entry">
				<span className="kb-typing" aria-label="Running">
					<span />
					<span />
					<span />
				</span>
			</div>
		);
	if (!text) return null;
	return (
		<div className="kb-entry">
			<div className="kb-event" data-state={run.status}>
				<span className="kb-event__label">{text}</span>
			</div>
		</div>
	);
}

/** Slack's mark: four bars of its colours turning around the middle. */
function SlackMark({ size }: { size: number }) {
	const colors = ["#36C5F0", "#2EB67D", "#ECB22E", "#E01E5A"];
	return (
		<svg width={size} height={size} viewBox="0 0 24 24" aria-hidden>
			{colors.map((color, index) => (
				<g key={color} transform={`rotate(${index * 90} 12 12)`} fill={color}>
					<rect x="3" y="8.6" width="8.4" height="2.6" rx="1.3" />
					<rect x="8.8" y="3" width="2.6" height="4.6" rx="1.3" />
				</g>
			))}
		</svg>
	);
}

/** GitHub's mark. */
function GithubMark({ size }: { size: number }) {
	return (
		<svg width={size} height={size} viewBox="0 0 24 24" aria-hidden fill="currentColor">
			<path d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56v-1.97c-3.2.7-3.87-1.54-3.87-1.54-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.68 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.04 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.58.23 2.75.11 3.04.74.81 1.19 1.83 1.19 3.09 0 4.41-2.69 5.38-5.26 5.67.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
		</svg>
	);
}
