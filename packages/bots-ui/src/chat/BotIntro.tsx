// A new (or cleared) chat with a bot: the bot speaks first. After a short typing beat, a greeting in its own bubble says
// who it is and what it is for, and what it already has to work with (its apps, with Connect for one its setup expects
// but the owner has not connected; its computer; the routines it runs). The owner's side holds the first moves as
// outlined bubbles in their own message colour; one goes into the message box to edit and send. Nothing here is a
// stored message: the chat stays empty until the owner writes.
import type { Bot, CatalogEntry, Routine } from "@knightcode/bots-protocol";
import { type CSSProperties, useEffect, useState } from "react";
import { BotAvatar } from "../avatar/BotAvatar.tsx";
import { AppTile } from "../connectors/Catalog.tsx";
import { ArrowUp, CalendarClock, Monitor, Plus } from "../icons/index.ts";
import { triggerWords } from "../routines/schedule-words.ts";
import { navigate } from "../shell/routes.ts";
import { useResource } from "../state/store.ts";

/** What a new chat offers to start from: the bot's own example tasks, or general ones that fit what it can do. */
export function firstTasks(bot: Pick<Bot, "starters" | "computerAccess">): string[] {
	if (bot.starters?.length) return bot.starters;
	return [
		"What can you help me with?",
		bot.computerAccess ? "Open this page and give me the main points:" : "Help me write a short email to:",
		"Every Friday at 4pm, remind me to review my week",
	];
}

/** The bot's kit: its apps split into connected and still to connect, and its active routines with a schedule. */
export function introKit(
	bot: Pick<Bot, "appIds">,
	catalog: readonly Pick<CatalogEntry, "id" | "name" | "icon" | "connection">[],
	routines: readonly Pick<Routine, "id" | "name" | "active" | "triggers">[],
) {
	const apps = bot.appIds.flatMap((id) => catalog.filter((entry) => entry.id === id));
	return {
		connected: apps.filter((entry) => entry.connection?.status === "connected"),
		toConnect: apps.filter((entry) => entry.connection?.status !== "connected"),
		routines: routines.filter((routine) => routine.active && routine.triggers.some((t) => t.kind === "schedule")),
	};
}

const SHOWN_ROUTINES = 2;
const TYPING_MS = 650;

export function BotIntro({ bot, onPick }: { bot: Bot; onPick?: (text: string) => void }) {
	const { data: catalog } = useResource("catalog", (api) => api.listCatalog({}));
	const { data: routineList } = useResource(`routines:${bot.id}`, (api) => api.listRoutines({ botId: bot.id }));
	const still = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
	// A beat of typing before the greeting, as the bot's replies arrive; none with reduced motion.
	const [typed, setTyped] = useState(still);
	useEffect(() => {
		if (still) return;
		setTyped(false);
		const timer = window.setTimeout(() => setTyped(true), TYPING_MS);
		return () => window.clearTimeout(timer);
	}, [bot.id, still]);

	const kit = introKit(bot, catalog?.entries ?? [], routineList?.routines ?? []);
	const tasks = onPick && !bot.archived ? firstTasks(bot) : [];
	const purpose = bot.purpose.trim();
	const hasKit = kit.connected.length + kit.toConnect.length + kit.routines.length > 0 || bot.computerAccess;
	const color = { "--kb-intro-you": `var(--kb-bubble-user-${bot.avatar.color}, var(--kb-bubble-user-default))` };
	return (
		<div className="kb-intro" data-ref="transcript-empty" style={color as CSSProperties}>
			<div className="kb-intro__bot">
				<span className="kb-intro__avatar">
					<BotAvatar bot={bot} size={32} />
				</span>
				{!typed ? (
					<div className="kb-bubble kb-intro__bubble" aria-hidden>
						<span className="kb-typing">
							<span />
							<span />
							<span />
						</span>
					</div>
				) : (
					<div className="kb-bubble kb-intro__bubble" data-shown="">
						<p className="kb-intro__hello">
							Hi, I'm <strong>{bot.name}</strong>.
						</p>
						<p className="kb-intro__purpose">{purpose || "Ask me a question, or hand me a task to work on."}</p>
						{hasKit && (
							<div className="kb-intro__kit">
								{(kit.connected.length > 0 || kit.toConnect.length > 0 || bot.computerAccess) && (
									<div className="kb-intro__tools" role="list" aria-label="What it works with">
										{kit.connected.map((entry) => (
											<span key={entry.id} className="kb-intro__tool" role="listitem">
												<AppTile entry={entry} size={16} />
												{entry.name}
											</span>
										))}
										{bot.computerAccess && (
											<span className="kb-intro__tool" role="listitem">
												<Monitor size={14} aria-hidden />
												{bot.privateComputer ? "Its own computer" : "A computer"}
											</span>
										)}
										{kit.toConnect.map((entry) => (
											<button
												key={entry.id}
												type="button"
												className="kb-intro__tool kb-intro__connect"
												role="listitem"
												title={`${bot.name} is set up to use ${entry.name}`}
												onClick={() => navigate({ name: "connectors", appId: entry.id })}
											>
												<Plus size={12} aria-hidden />
												Connect {entry.name}
											</button>
										))}
									</div>
								)}
								{kit.routines.length > 0 && (
									<ul className="kb-intro__routines" aria-label="Its routines">
										{kit.routines.slice(0, SHOWN_ROUTINES).map((routine) => (
											<li key={routine.id}>
												<CalendarClock size={13} aria-hidden />
												<span>
													<strong>{routine.name}</strong> ·{" "}
													{triggerWords(routine.triggers.find((t) => t.kind === "schedule")!)}
												</span>
											</li>
										))}
										{kit.routines.length > SHOWN_ROUTINES && (
											<li className="kb-intro__more">
												and {kit.routines.length - SHOWN_ROUTINES} more on the calendar
											</li>
										)}
									</ul>
								)}
							</div>
						)}
					</div>
				)}
			</div>
			{typed && tasks.length > 0 && (
				<div className="kb-intro__you">
					<span className="kb-intro__label">Start with</span>
					<ul className="kb-intro__moves" aria-label="Things to ask">
						{tasks.map((task, index) => (
							<li key={task} style={{ animationDelay: `${120 + index * 70}ms` }}>
								<button type="button" className="kb-intro__move" onClick={() => onPick?.(task)}>
									<span>{task}</span>
									<ArrowUp size={14} className="kb-intro__send" aria-hidden />
								</button>
							</li>
						))}
					</ul>
					<span className="kb-intro__hint">or press Tab in the message box</span>
				</div>
			)}
		</div>
	);
}
