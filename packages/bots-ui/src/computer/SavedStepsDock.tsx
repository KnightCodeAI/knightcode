// Browser tasks the bot saved as steps: each with its site, how many steps and how its last replay went. Its steps
// open below it; Replay asks the bot in the chat (with the values it needs, typed here), and Forget removes it.
import type { Bot, SavedSteps } from "@knightcode/bots-protocol";
import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Play, Trash2 } from "../icons/index.ts";
import { formatStamp } from "../chat/layout.ts";
import { Button } from "../primitives/Button.tsx";
import { Confirm } from "../primitives/Confirm.tsx";
import { Input } from "../primitives/Input.tsx";
import { useConversation, useResource, useStore } from "../state/store.ts";

export const savedStepsKey = (botId: string) => `saved-steps:${botId}`;

/** A step as the owner reads it: a value filled at replay shows as ‹month›. */
export const shownStep = (step: string) => {
	const slot = (_: string, name: string) => `‹${name.replaceAll("_", " ")}›`;
	return step.replace(/"\{\{(\w+)\}\}"/g, slot).replace(/\{\{(\w+)\}\}/g, slot);
};

/** What the chat says when the owner replays saved steps from here. */
export function replayMessage(label: string, values: Record<string, string>): string {
	const given = Object.entries(values).filter(([, value]) => value.trim());
	return `Replay the saved steps “${label}”${given.length ? ` with ${given.map(([name, value]) => `${name.replaceAll("_", " ")}: ${value.trim()}`).join(", ")}` : ""}.`;
}

/** How the steps' replays went, in a line. */
export function replayLine(saved: SavedSteps, now = Date.now()): string {
	if (!saved.lastReplayAt) return "Not replayed yet";
	// "Today 3:26 PM", "Yesterday 9:10 AM" or the day.
	const when = formatStamp(saved.lastReplayAt, now);
	if (saved.lastOutcome && !saved.lastOutcome.ok)
		return `Last replay stopped at step ${saved.lastOutcome.step} (${when})`;
	return `Replayed ${saved.replays === 1 ? "once" : `${saved.replays} times`}, last ${when.replace(/^(Today|Yesterday)/, (word) => word.toLowerCase())}`;
}

export function SavedStepsDock({ bot, onClose }: { bot: Bot; onClose: () => void }) {
	const { data, reload } = useResource(savedStepsKey(bot.id), (api) => api.listSavedSteps({ botId: bot.id }));
	// The chat's latest note that steps were saved, and whether the bot works: a save, or a replay ending, shows here.
	const view = useConversation({ botId: bot.id });
	const lastSaved = view?.entries.findLast(
		(entry) => entry.kind === "event" && entry.id.startsWith("event-steps-"),
	)?.id;
	const running = view?.running ?? false;
	useEffect(() => {
		reload();
	}, [reload, lastSaved, running]);
	const list = data?.savedSteps ?? [];
	return (
		<section className="kb-dock" aria-label="Saved steps">
			<header className="kb-dock__head">
				<span>Saved steps</span>
				<button type="button" className="kb-link-button" onClick={onClose}>
					Close
				</button>
			</header>
			<div className="kb-dock__body kb-steps">
				{data === undefined ? null : list.length === 0 ? (
					<p className="kb-settings__hint">
						When {bot.name} finishes a browser task you'll want again, it can save the steps here and replay them next
						time without working each one out. Ask it to “save these steps”.
					</p>
				) : (
					<ul className="kb-steps__list">
						{list.map((saved) => (
							<SavedRow key={saved.id} bot={bot} saved={saved} />
						))}
					</ul>
				)}
			</div>
		</section>
	);
}

function SavedRow({ bot, saved }: { bot: Bot; saved: SavedSteps }) {
	const store = useStore();
	const [open, setOpen] = useState(false);
	const [asking, setAsking] = useState(false);
	const [forgetting, setForgetting] = useState(false);
	const [values, setValues] = useState<Record<string, string>>({});
	const form = useRef<HTMLFormElement>(null);
	// The form opens under the steps: brought into view.
	useEffect(() => {
		if (asking) form.current?.scrollIntoView({ block: "nearest" });
	}, [asking]);
	const send = () => {
		store.socket.submit({ botId: bot.id }, replayMessage(saved.label, values));
		setAsking(false);
		setValues({});
	};
	const replay = () => (saved.placeholders.length ? setAsking(true) : send());
	const stepsId = `steps-${saved.id}`;
	return (
		<li className="kb-steps__item">
			<div className="kb-steps__row">
				<button
					type="button"
					className="kb-steps__toggle"
					aria-expanded={open}
					aria-controls={stepsId}
					onClick={() => setOpen(!open)}
				>
					{open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
					<span className="kb-steps__text">
						<span className="kb-steps__label">{saved.label}</span>
						<span className="kb-steps__meta">
							{[saved.site, `${saved.steps.length} ${saved.steps.length === 1 ? "step" : "steps"}`, replayLine(saved)]
								.filter(Boolean)
								.join(" · ")}
						</span>
					</span>
				</button>
				<div className="kb-steps__actions">
					<button
						type="button"
						className="kb-screen__tool"
						aria-label={`Replay ${saved.label}`}
						title="Replay"
						onClick={replay}
					>
						<Play size={14} strokeWidth={1.75} />
					</button>
					<button
						type="button"
						className="kb-screen__tool"
						aria-label={`Forget ${saved.label}`}
						title="Forget"
						onClick={() => setForgetting(true)}
					>
						<Trash2 size={14} strokeWidth={1.75} />
					</button>
				</div>
			</div>
			{open && (
				<div id={stepsId} className="kb-steps__detail">
					{saved.description && <p className="kb-steps__description">{saved.description}</p>}
					<ol className="kb-steps__steps">
						{saved.steps.map((step, index) => (
							<li
								key={`${index}:${step}`}
								className={
									saved.lastOutcome && !saved.lastOutcome.ok && saved.lastOutcome.step === index + 1
										? "kb-steps__step kb-steps__step--stopped"
										: "kb-steps__step"
								}
							>
								{shownStep(step)}
							</li>
						))}
					</ol>
					{saved.lastOutcome && !saved.lastOutcome.ok && (
						<p className="kb-steps__stopped">Stopped here last time: {saved.lastOutcome.reason}</p>
					)}
				</div>
			)}
			{asking && (
				<form
					ref={form}
					className="kb-steps__values"
					aria-label={`Values for ${saved.label}`}
					onSubmit={(event) => {
						event.preventDefault();
						send();
					}}
				>
					{saved.placeholders.map((name, index) => (
						<label key={name} className="kb-steps__value">
							<span>{name.replaceAll("_", " ")}</span>
							<Input
								// The form opens for these: the first field takes the typing.
								autoFocus={index === 0}
								value={values[name] ?? ""}
								onChange={(event) => setValues({ ...values, [name]: event.target.value })}
							/>
						</label>
					))}
					<div className="kb-steps__buttons">
						<Button variant="secondary" onClick={() => setAsking(false)}>
							Cancel
						</Button>
						<Button variant="primary" type="submit" disabled={saved.placeholders.some((name) => !values[name]?.trim())}>
							Replay
						</Button>
					</div>
				</form>
			)}
			{forgetting && (
				<Confirm
					title={`Forget “${saved.label}”`}
					action="Forget steps"
					pending="Forgetting…"
					danger
					onConfirm={async () => {
						await store.api.deleteSavedSteps({ botId: bot.id, id: saved.id });
						store.reload(savedStepsKey(bot.id));
					}}
					onClose={() => setForgetting(false)}
				>
					{bot.name} stops replaying these steps and works the task out again next time. You can ask it to save them
					again.
				</Confirm>
			)}
		</li>
	);
}
