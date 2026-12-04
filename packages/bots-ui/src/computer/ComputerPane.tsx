// The Computer tab, measured from the reference. The bot's screen as a small frame with its caption: asleep until
// pressed, then waking, then the live screen (pressing it opens the full view; an "Open" pill shows on hover), or a
// line saying the screen can't be reached, with Try again. While the bot works its pointer is drawn over the frame.
// Under the caption sit the computer's tools (terminal, files, maintenance), which the reference does not have.
// The full view (?full=1) covers the window: the screen, Watching / Take control (pressing the screen while watching
// pulses Take control), and Teach a task (?teach=1, from the composer's + menu). ?control=1 (a takeover card) opens it
// in control, and with ?handoff=<card> Stop becomes I'm done, which answers the card.
// The tab has one screen, on one connection: a layer laid over whichever frame shows it (the pane's, or the full
// view's), as the reference keeps its screen, so opening and closing the full view never reconnects it.
// Who has the screen shows on it (AgentLayer): while the bot works its computer, a flowing edge, rising dots and its
// pointer saying what it does, with "<bot> is in control · Take over · Stop"; the owner in control, "Return to <bot>";
// and when the bot asks the owner to take over, the open full view hands them the screen at once ("Done, return to
// <bot>"), while the pane's frame offers Take over.
import type { AvatarShape, Bot, ComputerState } from "@knightcode/bots-protocol";
import { Crosshair, Eye, FolderOpen, ListChecks, LogIn, Maximize2, Minimize2, SquareTerminal } from "../icons/index.ts";
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BotAvatarView } from "../avatar/BotAvatarView.tsx";
import { useResolvedTheme } from "../theme.ts";
import { colors } from "../tokens/tokens.ts";
import { navigate, useQueryParam } from "../shell/routes.ts";
import { type ScreenStep, screenStepKey } from "../state/cursor.ts";
import { computerKey, INBOX, useLive, useResource, useStore } from "../state/store.ts";
import { type ControlMode, openTakeover, useControlMode } from "./agent-control.ts";
import { AgentLayer } from "./AgentLayer.tsx";
import { BotCursor } from "./BotCursor.tsx";
import { FilesDock } from "./FilesDock.tsx";
import { Maintenance } from "./Maintenance.tsx";
import { PointLayer } from "./PointNote.tsx";
import { ProtectedInput } from "./ProtectedInput.tsx";
import { SavedStepsDock } from "./SavedStepsDock.tsx";
import { type ScreenFailure, type ScreenState, ScreenViewer } from "./ScreenViewer.tsx";
import { RecordingBar, TeachBanner, useElapsed } from "./TeachBar.tsx";
import { setControl, stopRecording, useRecording } from "./teach.ts";
import { TerminalDock } from "./TerminalDock.tsx";

/** What the frame shows when it is not the live screen. */
export type Stage =
	| { kind: "asleep" }
	| { kind: "starting"; label: string }
	| { kind: "unreachable"; title: string; outOfTime?: boolean }
	| { kind: "live" };

const JOB_LABELS: Record<NonNullable<ComputerState["job"]>["action"], string> = {
	stop: "Stopping",
	update: "Updating",
	recover: "Recovering",
	reset: "Resetting",
};

/** A screen failure's title: the reference's "Can't reach the screen", unless the reason is worth saying. */
export function failureTitle(failure: ScreenFailure | undefined): string {
	switch (failure?.reason) {
		case "spending_limit":
			return "No computer time left";
		case "maintenance":
			return "Computer is under maintenance";
		case "expired":
			return "Screen access expired";
		default:
			return "Can't reach the screen";
	}
}

/** The frame's stage from the computer's state, whether the screen was asked for, and how loading it went. */
export function previewStage(
	computer: ComputerState | undefined,
	requested: boolean,
	screen: Omit<ScreenState, "retry">,
	stateFailed = false,
): Stage {
	// The computer's state never arrived: say so, with Retry, never "Waking up" forever.
	if (!computer && stateFailed) return { kind: "unreachable", title: "Can't reach the screen" };
	if (computer?.job) return { kind: "starting", label: `${computer.job.step ?? JOB_LABELS[computer.job.action]}…` };
	if (computer?.status === "saving") return { kind: "starting", label: "Saving…" };
	if (screen.failure)
		return {
			kind: "unreachable",
			title: failureTitle(screen.failure),
			...(screen.failure.reason === "spending_limit" ? { outOfTime: true } : {}),
		};
	if (computer?.status === "error") return { kind: "unreachable", title: "Can't reach the screen" };
	// Not known yet: starting, as the reference shows it, never a flash of "asleep" before an awake screen.
	if (!computer) return { kind: "starting", label: "Waking up…" };
	if (!requested) return { kind: "asleep" };
	if (computer?.status === "restoring") return { kind: "starting", label: "Setting up…" };
	if (screen.loading || computer?.status !== "awake") return { kind: "starting", label: "Waking up…" };
	return { kind: "live" };
}

type Dock = "terminal" | "files" | "steps";

/** The panel content of the Computer tab. */
export function ComputerPane({ bot }: { bot: Bot }) {
	const store = useStore();
	const {
		data: computer,
		error: stateError,
		reload: reloadState,
	} = useResource(computerKey(bot), (api) => api.getComputer(bot.privateComputer ? { botId: bot.id } : {}));
	const askControl = useQueryParam("control") !== null;
	const handoff = useQueryParam("handoff");
	const armed = useQueryParam("teach") !== null;
	const full = useQueryParam("full") !== null || askControl || armed;
	const recording = useRecording();
	const recordingHere = recording?.botId === bot.id ? recording : undefined;
	const [dock, setDock] = useState<Dock>();
	// The user pressed the asleep frame: the screen is asked for, which wakes the computer.
	const [woken, setWoken] = useState(false);
	const controlling = computer?.screens.some((s) => s.botId === bot.id && s.controller === "user") ?? false;
	// Who has the screen: the bot working it, the owner, or the bot asking the owner to take over.
	const step = useLive<ScreenStep>(screenStepKey(bot.id));
	const { data: inbox } = useResource(INBOX, (api) => api.listInbox({}));
	const takeover = openTakeover(inbox?.items, bot.id);
	const mode = useControlMode({
		working: bot.status === "working",
		step,
		controlling,
		asking: takeover !== undefined,
	});
	// The takeover a Done answers: the one the full view was opened for, else the bot's open one.
	const handoffId = handoff ?? takeover?.entryId ?? null;
	const status = computer?.status;
	const busy = status === "maintenance" || status === "saving";
	const asleep = status === "off" || status === "sleeping";
	// Opening the screen wakes the computer, so an asleep one waits for a press (or the full view, or a recording).
	// Nothing is asked for before the computer's state is known: asking would wake an asleep one.
	const requested = computer !== undefined && !busy && (!asleep || woken || full || recordingHere !== undefined);
	// The press has done its job once the computer is up: when it sleeps again the frame goes back to asleep.
	useEffect(() => {
		if (status === "awake") setWoken(false);
	}, [status]);
	// Input goes only through the full view; the pane's small frame always just watches. Watching and control share
	// one connection: taking control only turns its input on (the Worker passes input while the user holds control),
	// so it never reconnects, as in the reference.
	const inControl = controlling && full;
	const { url, error, retry } = useCapability(bot.id, requested);
	// The one screen's state as its viewer reports it, and the frames it can show in.
	const [screen, setScreen] = useState<Omit<ScreenState, "retry">>({ loading: true });
	const [paneSlot, setPaneSlot] = useState<HTMLDivElement | null>(null);
	const [fullSlot, setFullSlot] = useState<HTMLDivElement | null>(null);
	const [fullOverlay, setFullOverlay] = useState<HTMLDivElement | null>(null);
	const layerId = useId();

	// Arriving with ?control=1 asks for control once, as soon as the computer's state is known.
	const asked = useRef(false);
	useEffect(() => {
		if (!askControl) asked.current = false;
		else if (computer && !asked.current) {
			asked.current = true;
			if (!controlling) void setControl(store, bot.id, true);
		}
	});
	const path = `/bots/${encodeURIComponent(bot.id)}/computer`;
	const open = () => navigate(`${path}?full=1`);
	const close = () => {
		// Leaving the full view hands the computer back, so the bot is never left locked out by a closed window; a
		// recording keeps control until it is stopped.
		if (controlling && !recordingHere) void setControl(store, bot.id, false);
		navigate(path, { replace: true });
	};
	// Done, return to the bot: the answer hands the screen back and the bot goes on, which the view stays open to show.
	const done = () => {
		if (handoffId) store.socket.answer({ botId: bot.id }, handoffId, "done");
		navigate(`${path}?full=1`, { replace: true });
	};
	// The bot asks for the owner while the full view is open on its screen: the screen is theirs at once, as handing
	// over control is, with Done to give it back. Once per request; a request they hand back is not taken again.
	const handedOver = useRef(new Set<string>());
	const takeoverId = takeover?.entryId;
	useEffect(() => {
		if (!full || !takeoverId || status !== "awake" || handedOver.current.has(takeoverId)) return;
		handedOver.current.add(takeoverId);
		if (!controlling) void setControl(store, bot.id, true);
		if (handoff !== takeoverId) navigate(`${path}?full=1&handoff=${encodeURIComponent(takeoverId)}`, { replace: true });
	}, [full, takeoverId, status, controlling, handoff, path, store, bot.id]);

	// What the pane's frame draws over the screen: its stage, the bot's pointer, a recording, and the frame as a button.
	const paneOverlay = (state: ScreenState) => {
		const stage = previewStage(computer, requested, state, stateError !== undefined);
		const action =
			stage.kind === "live"
				? "open"
				: stage.kind === "asleep"
					? "wake"
					: stage.kind === "starting" && woken && !busy
						? "waking"
						: undefined;
		return (
			<>
				{stage.kind !== "live" && (
					<PreviewStage
						stage={stage}
						shape={bot.avatar.shape}
						computer={computer}
						onRetry={() => (setWoken(true), computer ? state.retry() : reloadState())}
					/>
				)}
				{stage.kind === "live" && (
					<div className="kb-computer__cursor-box">
						<AgentLayer botId={bot.id} mode={mode} compact />
						<BotCursor botId={bot.id} label={mode === "agent" ? step?.label : undefined} />
					</div>
				)}
				{recordingHere && <PreviewRecording recording={recordingHere} />}
				{stage.kind === "live" && !recordingHere && (mode === "agent" || mode === "asking") && (
					<PaneControl
						name={bot.name}
						mode={mode}
						onTake={() =>
							navigate(
								takeover ? `${path}?control=1&handoff=${encodeURIComponent(takeover.entryId)}` : `${path}?control=1`,
							)
						}
					/>
				)}
				{action && (
					<button
						type="button"
						className="kb-computer__open"
						data-over-stage={action !== "open" || undefined}
						aria-label={action === "open" ? "Open computer" : "Wake computer"}
						aria-disabled={action === "waking" || undefined}
						onClick={() => (action === "open" ? open() : action === "wake" ? setWoken(true) : undefined)}
					>
						{/* Asleep, the frame says what clicking it does: the whole frame stays the button. */}
						{action === "wake" && (
							<span className="kb-computer__wake" aria-hidden="true">
								Wake computer
							</span>
						)}
						{action === "open" && !recordingHere && (
							<span className="kb-computer__pill">
								<Maximize2 size={12} strokeWidth={2} aria-hidden="true" />
								Open
							</span>
						)}
					</button>
				)}
			</>
		);
	};

	return (
		<div className="kb-computer">
			<div className="kb-computer__preview" role="region" aria-label="Computer preview">
				{/* The frame the screen shows in while the full view is closed; the screen itself is in the layer. */}
				<div
					ref={setPaneSlot}
					className="kb-screen"
					data-live={previewStage(computer, requested, screen).kind === "live" || undefined}
					aria-owns={full ? undefined : layerId}
				/>
				<span className="kb-computer__caption">
					<span>
						{recordingHere
							? `${bot.name} is learning your steps…`
							: `${bot.name}'s ${bot.privateComputer ? "own computer" : "screen"}`}
					</span>
				</span>
			</div>
			{bot.recordingSince !== undefined && <TabRecordingBar bot={bot} since={bot.recordingSince} />}
			<div className="kb-computer__tools" role="toolbar" aria-label="Computer tools">
				<button
					type="button"
					className="kb-screen__tool"
					aria-label="Terminal"
					title="Terminal"
					aria-pressed={dock === "terminal"}
					onClick={() => setDock((current) => (current === "terminal" ? undefined : "terminal"))}
				>
					<SquareTerminal size={14} strokeWidth={1.75} />
				</button>
				<button
					type="button"
					className="kb-screen__tool"
					aria-label="Files"
					title="Files"
					aria-pressed={dock === "files"}
					onClick={() => setDock((current) => (current === "files" ? undefined : "files"))}
				>
					<FolderOpen size={14} strokeWidth={1.75} />
				</button>
				<button
					type="button"
					className="kb-screen__tool"
					aria-label="Saved steps"
					title="Saved steps"
					aria-pressed={dock === "steps"}
					onClick={() => setDock((current) => (current === "steps" ? undefined : "steps"))}
				>
					<ListChecks size={14} strokeWidth={1.75} />
				</button>
				<Maintenance computer={computer} bot={bot} />
			</div>
			{dock === "terminal" && (
				<TerminalDock
					botId={bot.id}
					controlling={controlling}
					onTake={() => void setControl(store, bot.id, true)}
					onClose={() => {
						setDock(undefined);
						if (controlling && !full && !recordingHere) void setControl(store, bot.id, false);
					}}
				/>
			)}
			{dock === "files" && <FilesDock botId={bot.id} onClose={() => setDock(undefined)} />}
			{dock === "steps" && <SavedStepsDock bot={bot} onClose={() => setDock(undefined)} />}
			{/* Over the whole window, out of the pane's stacking context: the full view, then the one screen. */}
			{createPortal(
				<>
					{full && (
						<FullView
							bot={bot}
							computer={computer}
							hasScreen={url !== undefined}
							screen={screen}
							layerId={layerId}
							overlayHost={fullOverlay}
							controlling={controlling}
							handoff={handoffId !== null}
							mode={mode}
							stepLabel={step?.label}
							reason={takeover?.reason}
							armed={armed}
							recording={recordingHere}
							onSlot={setFullSlot}
							onRetry={retry}
							onTake={() => void setControl(store, bot.id, true)}
							onStop={() => void setControl(store, bot.id, false)}
							onStopBot={() => store.socket.stop({ botId: bot.id })}
							onDone={done}
							onClose={close}
							onTeachDone={() => navigate(`${path}?full=1`, { replace: true })}
						/>
					)}
					<ScreenLayer
						id={layerId}
						slot={full ? fullSlot : paneSlot}
						name={full ? "full" : "pane"}
						recording={full && recordingHere !== undefined}
					>
						<ScreenViewer
							capabilityUrl={url}
							mode={inControl ? "control" : "view"}
							error={error ? "Could not connect to the computer." : undefined}
							onRetry={retry}
							title={`${bot.name}'s ${bot.privateComputer ? "own computer" : "screen"}`}
							onState={setScreen}
							// The full view draws its own overlay into this, from its own state.
							overlay={full ? () => <div ref={setFullOverlay} className="kb-screen__overlay" /> : paneOverlay}
						/>
					</ScreenLayer>
				</>,
				document.body,
			)}
		</div>
	);
}

/**
 * The tab's one screen, laid over whichever frame shows it so moving between frames never reloads it. It follows the
 * frame every animation frame (the pane sliding or being resized, the window resizing, the pane scrolling) and is
 * clipped wherever the frame is clipped (a scrolled or closing pane).
 */
function ScreenLayer({
	id,
	slot,
	name,
	recording,
	children,
}: {
	id: string;
	slot: HTMLElement | null;
	name: "pane" | "full";
	recording: boolean;
	children: ReactNode;
}) {
	const layer = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		const element = layer.current;
		// Between one frame going and the next arriving the screen stays where it was.
		if (!element || !slot) return;
		const clips: Element[] = [];
		for (let at = slot.parentElement; at && at !== document.body; at = at.parentElement)
			if (getComputedStyle(at).overflow !== "visible") clips.push(at);
		let last = "";
		let next = 0;
		const follow = () => {
			next = requestAnimationFrame(follow);
			const frame = slot.getBoundingClientRect();
			let { top, right, bottom, left } = frame;
			for (const clip of clips) {
				const box = clip.getBoundingClientRect();
				top = Math.max(top, box.top);
				right = Math.min(right, box.right);
				bottom = Math.min(bottom, box.bottom);
				left = Math.max(left, box.left);
			}
			const inset = [top - frame.top, frame.right - right, frame.bottom - bottom, left - frame.left].map((edge) =>
				Math.max(0, edge),
			);
			const key = `${frame.left},${frame.top},${frame.width},${frame.height},${inset}`;
			if (key === last) return;
			last = key;
			// left/top, not a transform: layout snaps them to pixels, so the screen stays as sharp as it was in place.
			element.style.left = `${frame.left}px`;
			element.style.top = `${frame.top}px`;
			element.style.width = `${frame.width}px`;
			element.style.height = `${frame.height}px`;
			element.style.clipPath = inset.some((edge) => edge > 0)
				? `inset(${inset.map((edge) => `${edge}px`).join(" ")})`
				: "";
		};
		follow();
		return () => cancelAnimationFrame(next);
	}, [slot]);
	return (
		<div
			ref={layer}
			id={id}
			className="kb-screen-layer"
			data-ref="screen-layer"
			data-slot={name}
			data-recording={recording || undefined}
		>
			{children}
		</div>
	);
}

/** The frame's mark and words when it is not the live screen; words cross-fade when the stage changes. */
function PreviewStage({
	stage,
	shape,
	computer,
	onRetry,
}: {
	stage: Exclude<Stage, { kind: "live" }>;
	shape: AvatarShape;
	computer: ComputerState | undefined;
	onRetry: () => void;
}) {
	const theme = useResolvedTheme();
	// Measured: a screen it cannot reach leaves the mark neutral, not upset; only asleep and busy jobs change it.
	const state = stage.kind === "asleep" ? "sleeping" : computer?.job ? "progress" : "idle";
	return (
		<div className="kb-stage" data-stage={stage.kind}>
			<span className="kb-stage__avatar">
				<span className="kb-stage__mark" data-asleep={stage.kind === "asleep" || undefined}>
					{/* Measured: the mark is drawn in the tertiary text colour. */}
					<BotAvatarView
						shape={shape}
						color="gray"
						ink={colors[theme].textTertiary}
						state={state}
						size={32}
						pointerArea=".kb-screen"
					/>
				</span>
				<span className="kb-stage__zs" data-shown={stage.kind === "asleep" || undefined} aria-hidden="true">
					<span />
					<span />
					<span />
				</span>
			</span>
			<span className="kb-stage__words">
				{/* One line at a time: a new stage's words replace the old ones and fade in, never over them. */}
				<span key={stage.kind} className="kb-stage__lines">
					<StageLines stage={stage} onRetry={onRetry} />
				</span>
			</span>
		</div>
	);
}

function StageLines({ stage, onRetry }: { stage: Exclude<Stage, { kind: "live" }>; onRetry: () => void }) {
	if (stage.kind === "starting")
		return (
			<span className="kb-stage__title">
				<span className="kb-shimmer" role="status">
					{stage.label}
				</span>
			</span>
		);
	return (
		<>
			<span className="kb-stage__title" data-still role={stage.kind === "unreachable" ? "alert" : "status"}>
				{stage.kind === "asleep" ? "Computer is asleep" : stage.title}
			</span>
			{stage.kind === "unreachable" && (
				<span className="kb-stage__second">
					{/* Out of computer time: the way out is more time, then trying again. */}
					{stage.outOfTime && (
						<button
							type="button"
							className="kb-stage__retry"
							onClick={() => navigate({ name: "settings", section: "billing" })}
						>
							Get more time
						</button>
					)}
					<button type="button" className="kb-stage__retry" onClick={onRetry}>
						Try again
					</button>
				</span>
			)}
		</>
	);
}

/** The pane's frame while the user records a task: a red frame, the elapsed time and Stop & save. */
function PreviewRecording({ recording }: { recording: { startedAt: number } }) {
	const store = useStore();
	const time = useElapsed(recording.startedAt);
	return (
		<>
			<span className="kb-computer__recording" aria-hidden="true" />
			<span className="kb-computer__rec">● REC {time}</span>
			<span className="kb-computer__rec-stop">
				<button
					type="button"
					className="kb-computer-full__take"
					aria-label="Stop and save recording"
					onClick={() => void stopRecording(store, true)}
				>
					Stop &amp; save
				</button>
			</span>
		</>
	);
}

/** Over the whole window, always dark: a top bar with Exit fullscreen, the screen as large as fits, and its controls. */
function FullView({
	bot,
	computer,
	hasScreen,
	screen,
	layerId,
	overlayHost,
	controlling,
	handoff,
	mode,
	stepLabel,
	reason,
	armed,
	recording,
	onSlot,
	onRetry,
	onTake,
	onStop,
	onStopBot,
	onDone,
	onClose,
	onTeachDone,
}: {
	bot: Bot;
	computer: ComputerState | undefined;
	/** A capability URL is in hand. */
	hasScreen: boolean;
	/** The tab's one screen, which the layer lays over this view's frame. */
	screen: Omit<ScreenState, "retry">;
	layerId: string;
	/** Where this view draws over the screen, inside the layer. */
	overlayHost: HTMLElement | null;
	controlling: boolean;
	handoff: boolean;
	/** Who has the screen. */
	mode: ControlMode;
	/** What the bot last did on its screen, said by its pointer while it is in control. */
	stepLabel: string | undefined;
	/** What the bot asked the owner to take over for. */
	reason: string | undefined;
	armed: boolean;
	recording: { startedAt: number } | undefined;
	/** This view's frame for the screen. */
	onSlot: (element: HTMLDivElement | null) => void;
	onRetry: () => void;
	onTake: () => void;
	onStop: () => void;
	/** Stops the bot's run (the × beside Take over). */
	onStopBot: () => void;
	onDone: () => void;
	onClose: () => void;
	/** Teaching started or was dismissed: the banner goes. */
	onTeachDone: () => void;
}) {
	// Pressing the screen while only watching pulses Take control (each press restarts it) for 2.5 s.
	const [hint, setHint] = useState(0);
	// Pointing something out to the bot: the screen takes the owner's click for that, not the computer.
	const [pointing, setPointing] = useState(false);
	useEffect(() => {
		if (hint === 0) return;
		const timer = setTimeout(() => setHint(0), 2500);
		return () => clearTimeout(timer);
	}, [hint]);
	// A phone's keyboard covers the bottom of the window without resizing it: the view ends where the keyboard begins,
	// so the screen being typed into stays in sight. (Zooming the page is not a keyboard: the scale cancels it out.)
	const root = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const viewport = window.visualViewport;
		if (!viewport) return;
		const fit = () => {
			const covered = Math.max(0, Math.round(window.innerHeight - viewport.height * viewport.scale));
			root.current?.style.setProperty("--kb-keyboard-inset", `${covered}px`);
		};
		fit();
		viewport.addEventListener("resize", fit);
		return () => viewport.removeEventListener("resize", fit);
	}, []);
	const hasControl = controlling || handoff;
	const status = computer?.status;
	const job = computer?.job;
	// The reference's stage: the live screen with its control bar, or a line in place of the screen.
	const asleep = status === "off" || status === "sleeping";
	const line: { message: string; isBusy: boolean; action?: string } | undefined = job
		? { message: `${job.step ?? JOB_LABELS[job.action]}…`, isBusy: true }
		: status === "saving"
			? { message: "Saving…", isBusy: true }
			: // It went to sleep while open (idle, its time cap, the provider's limit), which ended the screen: as the
				// pane says it, with a way to wake it. Opening it asleep wakes it, as Starting desktop below.
				asleep && screen.failure
				? { message: "Computer is asleep", isBusy: false, action: "Wake computer" }
				: screen.failure || status === "error"
					? { message: `Can't reach ${bot.name}'s screen`, isBusy: false }
					: status === "restoring"
						? { message: "Setting up the computer", isBusy: true }
						: status === "starting" || (!hasScreen && status !== "awake")
							? { message: "Starting desktop", isBusy: true }
							: // Awake while the screen swaps between view and control: Connecting, with the bar kept.
								undefined;
	const live = line === undefined;
	const teaching = recording ?? (armed && live && !handoff ? "armed" : undefined);
	// Only once the screen shows: pointing at a screen still connecting would be pointing blind.
	const canPoint = live && !hasControl && !teaching && !screen.loading;
	const pointingNow = pointing && canPoint;
	const self = (handler: () => void) => (event: { target: unknown; currentTarget: unknown }) => {
		if (event.target === event.currentTarget) handler();
	};
	return (
		<div
			ref={root}
			className="kb-computer-full"
			role="dialog"
			aria-label={`${bot.name}'s ${bot.privateComputer ? "own computer" : "screen"}`}
		>
			<div className="kb-computer-full__bar">
				<span className="kb-computer-full__title" />
				<div className="kb-computer-full__actions">
					{handoff && !live && (
						<button type="button" className="kb-computer-full__done" onClick={onDone}>
							I'm done
						</button>
					)}
					{canPoint && (
						<button
							type="button"
							className="kb-computer-full__tool"
							aria-label="Point at something"
							title="Point at something on the page and tell the bot about it"
							aria-pressed={pointingNow}
							onClick={() => setPointing(!pointingNow)}
						>
							<Crosshair size={16} strokeWidth={1.75} />
						</button>
					)}
					<button type="button" className="kb-computer-full__tool" aria-label="Exit fullscreen" onClick={onClose}>
						<Minimize2 size={16} strokeWidth={1.75} />
					</button>
				</div>
			</div>
			<div className="kb-computer-full__body" data-recording={recording ? true : undefined} onClick={self(onClose)}>
				{teaching === "armed" ? (
					<TeachBanner botId={bot.id} name={bot.name} onStarted={onTeachDone} onDismiss={onTeachDone} />
				) : (
					teaching && <RecordingBar startedAt={teaching.startedAt} name={bot.name} onSaved={onClose} />
				)}
				<div className="kb-computer-full__stage" onClick={self(onClose)}>
					<div
						ref={onSlot}
						className={`kb-screen kb-computer-full__frame${line ? " kb-computer-full__frame--empty" : ""}`}
						aria-owns={layerId}
					/>
					{overlayHost &&
						createPortal(
							<>
								{live && !screen.loading && (
									<div className="kb-computer__cursor-box">
										<AgentLayer botId={bot.id} mode={recording ? "watching" : mode} />
										{/* The owner's own pointer is the one on the screen while they have it. */}
										{mode !== "user" && <BotCursor botId={bot.id} label={mode === "agent" ? stepLabel : undefined} />}
									</div>
								)}
								{line ? (
									<FullPlaceholder
										message={line.message}
										isBusy={line.isBusy}
										action={line.action}
										shape={bot.avatar.shape}
										onRetry={onRetry}
									/>
								) : (
									screen.loading && (
										<span className="kb-computer-full__connecting">
											<BusyLabel shape={bot.avatar.shape} label="Connecting" />
										</span>
									)
								)}
								{pointingNow ? (
									<PointLayer bot={bot} onDone={() => setPointing(false)} />
								) : (
									live &&
									!hasControl && (
										<span className="kb-computer-full__press" onPointerDown={() => setHint((n) => n + 1)} />
									)
								)}
								{recording && <span className="kb-computer-full__recording" aria-hidden="true" />}
							</>,
							overlayHost,
						)}
				</div>
				{live && (
					<div className="kb-computer-full__controls" onClick={self(onClose)}>
						<div className="kb-computer-full__control" data-mode={mode}>
							<ControlState
								name={bot.name}
								mode={mode}
								handoff={handoff}
								reason={reason}
								pointing={pointingNow}
								hint={hint > 0}
							/>
							{!hasControl ? (
								<span className="kb-computer-full__offer">
									<span
										key={hint}
										className="kb-computer-full__hint"
										data-shown={hint > 0 || undefined}
										aria-hidden="true"
									/>
									<button
										type="button"
										className="kb-computer-full__take"
										onClick={() => {
											setHint(0);
											onTake();
										}}
									>
										{mode === "watching" ? "Take control" : "Take over"}
									</button>
								</span>
							) : handoff ? (
								<button type="button" className="kb-computer-full__take" onClick={onDone}>
									Done, return to {bot.name}
								</button>
							) : recording ? (
								<button type="button" className="kb-computer-full__stop" onClick={onStop}>
									Stop
								</button>
							) : (
								<button type="button" className="kb-computer-full__stop" onClick={onStop}>
									Return to {bot.name}
								</button>
							)}
							{mode === "agent" && (
								<button
									type="button"
									className="kb-computer-full__end"
									aria-label={`Stop ${bot.name}`}
									title={`Stop ${bot.name}`}
									onClick={onStopBot}
								>
									Stop
								</button>
							)}
						</div>
					</div>
				)}
				{/* Above the screen's layer, which it overlaps at the stage's corner. */}
				{controlling &&
					createPortal(
						<div className="kb-computer-full__docks">
							<ProtectedInput botId={bot.id} />
						</div>,
						document.body,
					)}
			</div>
		</div>
	);
}

/** The control bar's words: who has the screen, as the reference says it. */
function ControlState({
	name,
	mode,
	handoff,
	reason,
	pointing,
	hint,
}: {
	name: string;
	mode: ControlMode;
	handoff: boolean;
	reason: string | undefined;
	pointing: boolean;
	hint: boolean;
}) {
	const on = mode === "user";
	// Two lines: whose screen it is, then who has it now in the mode's colour (and why, when the bot asked).
	const status =
		mode === "agent"
			? "is in control"
			: mode === "asking"
				? "needs you"
				: on
					? "You're in control"
					: pointing
						? "Click what you want to point out"
						: "Watching";
	return (
		<span className="kb-computer-full__state" data-on={on || undefined} data-mode={mode} aria-live="polite">
			<span className="kb-control-mark" data-mode={mode} aria-hidden="true">
				{mode === "agent" ? (
					<WorkingMark />
				) : mode === "asking" ? (
					<LogIn size={16} strokeWidth={1.75} />
				) : on ? (
					<PointerWindow />
				) : (
					<Eye size={16} strokeWidth={1.75} />
				)}
			</span>
			<span className="kb-computer-full__words">
				<span className="kb-computer-full__name">{name}</span>{" "}
				<span className="kb-computer-full__status">
					{status}
					{(mode === "asking" || (on && handoff)) && reason && (
						<span className="kb-computer-full__reason">
							<span aria-hidden="true"> · </span>
							{reason}
						</span>
					)}
				</span>
			</span>
			{!on && hint && (
				<span className="kb-visually-hidden">
					{mode === "watching" ? "Take control" : "Take over"} to click and type
				</span>
			)}
		</span>
	);
}

/** Over the pane's frame while the bot works its screen or asks for the owner: who has it, and Take over. */
function PaneControl({ name, mode, onTake }: { name: string; mode: "agent" | "asking"; onTake: () => void }) {
	return (
		<span className="kb-pane-control" data-mode={mode}>
			{mode === "agent" ? (
				<span className="kb-agent-dot" aria-hidden="true" />
			) : (
				<LogIn size={12} strokeWidth={1.75} aria-hidden="true" />
			)}
			<span className="kb-pane-control__words">{mode === "agent" ? `${name} is in control` : `${name} needs you`}</span>
			<button type="button" className="kb-pane-control__take" onClick={onTake}>
				Take over
			</button>
		</span>
	);
}

/** The full view's line in place of the screen: a busy one with the orbiting mark, or a failure with Retry. */
function FullPlaceholder({
	message,
	isBusy,
	action = "Retry",
	shape,
	onRetry,
}: {
	message: string;
	isBusy: boolean;
	action?: string | undefined;
	shape: AvatarShape;
	onRetry: () => void;
}) {
	return (
		<div className="kb-computer-full__placeholder">
			{isBusy ? (
				<BusyLabel shape={shape} label={message} />
			) : (
				<>
					<span className="kb-computer-full__message" role="alert">
						{message}
					</span>
					<button type="button" className="kb-computer-full__retry" onClick={onRetry}>
						{action}
					</button>
				</>
			)}
		</div>
	);
}

/** The orbiting mark over a shimmering label. */
function BusyLabel({ shape, label }: { shape: AvatarShape; label: string }) {
	return (
		<span className="kb-busy">
			<BotAvatarView
				shape={shape}
				color="black"
				ink="rgb(245, 245, 245)"
				state="orbit"
				size={56}
				isInteractive={false}
				isFollowingPointer={false}
			/>
			<span className="kb-busy__label">
				<span className="kb-shimmer" role="status">
					{label}
				</span>
			</span>
		</span>
	);
}

/** "You're in control": a window whose corner a pointer covers. */
/** The bot at work: rays turning around a pointer. Still with reduced motion. */
function WorkingMark() {
	return (
		<svg width={20} height={20} viewBox="0 0 20 20" fill="none" aria-hidden="true">
			<g className="kb-control-mark__rays" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
				{[0, 45, 90, 135, 180, 225, 270, 315].map((angle, index) => (
					<line
						key={angle}
						x1="8"
						y1="1.4"
						x2="8"
						y2="3.6"
						opacity={0.25 + (index / 7) * 0.75}
						transform={`rotate(${angle} 8 8)`}
					/>
				))}
			</g>
			<path
				d="M8.6 8.1l6 2.4a.35.35 0 0 1 0 .66l-2.45.9a.6.6 0 0 0-.36.36l-.9 2.45a.35.35 0 0 1-.66 0l-2.4-6a.38.38 0 0 1 .5-.5z"
				transform="translate(3 3)"
				fill="currentColor"
				stroke="rgba(0, 0, 0, 0.35)"
				strokeWidth="0.5"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

function PointerWindow() {
	return (
		<svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
			<path
				d="M6.75 13.5H4.25a1.75 1.75 0 0 1-1.75-1.75v-7.5A1.75 1.75 0 0 1 4.25 2.5h7.5a1.75 1.75 0 0 1 1.75 1.75v2.5"
				stroke="currentColor"
				strokeWidth="1.3"
				strokeLinecap="round"
			/>
			<path
				d="M8.4 7.9l5.8 2.3a.35.35 0 0 1 0 .65l-2.4.9a.6.6 0 0 0-.35.35l-.9 2.4a.35.35 0 0 1-.65 0L7.9 8.4a.38.38 0 0 1 .5-.5z"
				fill="currentColor"
				stroke="currentColor"
				strokeWidth="0.6"
				strokeLinejoin="round"
			/>
		</svg>
	);
}

/** Opening the capability wakes the computer; renew it before expiry and make request failures retryable. */
function useCapability(botId: string, wanted: boolean) {
	const store = useStore();
	const [url, setUrl] = useState<string>();
	const [error, setError] = useState(false);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		setUrl(undefined);
		setError(false);
		if (!wanted) return;
		let live = true;
		// No renewal: the token is checked once, when the screen connects, and a new URL would reload the screen. A
		// failed screen asks for a fresh one through retry.
		store.api.getScreen({ botId, mode: "view" }).then(
			(result) => live && setUrl(result.url),
			() => live && setError(true),
		);
		return () => {
			live = false;
		};
	}, [store, botId, wanted, attempt]);
	return { url, error, retry: () => setAttempt((current) => current + 1) };
}

/** While the bot records its browser tab: how long so far, and Stop, which ends it and posts the video in the chat. */
export function TabRecordingBar({ bot, since }: { bot: Bot; since: number }) {
	const store = useStore();
	const elapsed = useElapsed(since);
	const [stopping, setStopping] = useState(false);
	const [failed, setFailed] = useState(false);
	const stop = async () => {
		setStopping(true);
		setFailed(false);
		try {
			await store.api.stopTabRecording({ botId: bot.id });
		} catch {
			setFailed(true);
		} finally {
			setStopping(false);
		}
	};
	return (
		<div className="kb-tab-recording" role="status">
			<span className="kb-tab-recording__dot" aria-hidden />
			<span className="kb-tab-recording__text">
				{failed ? "Couldn't stop the recording. Try again." : `Recording ${bot.name}'s tab · ${elapsed}`}
			</span>
			<button type="button" className="kb-link-button" disabled={stopping} onClick={() => void stop()}>
				{stopping ? "Stopping…" : "Stop"}
			</button>
		</div>
	);
}
