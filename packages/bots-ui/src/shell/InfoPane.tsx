// A bot's details pane: avatar and name, then Details (routines and settings), Library and Computer.
import { ModelPicker } from "../bot/ModelPicker.tsx";
import { ApiError, type Bot } from "@knightcode/bots-protocol";
import { useToast } from "../primitives/Toast.tsx";
import { Pencil, Settings, Share, X } from "../icons/index.ts";
import { useEffect, useState } from "react";
import { BotAvatar } from "../avatar/BotAvatar.tsx";
import { IconButton } from "../primitives/IconButton.tsx";
import { Select } from "../primitives/Select.tsx";
import { Tabs } from "../primitives/Tabs.tsx";
import { AvatarPopover } from "../bot/AvatarEditor.tsx";
import { exportRecipe } from "../bot/ExportBot.tsx";
import { ComputerPane } from "../computer/ComputerPane.tsx";
import { RoutineEditor } from "../routines/RoutineEditor.tsx";
import { RoutineList } from "../routines/RoutineList.tsx";
import { MemoryViewer } from "../bot/MemoryViewer.tsx";
import { BOTS, type BotList, useStore } from "../state/store.ts";
import { PaneLibrary } from "./PaneLibrary.tsx";
import { navigate, type PaneView } from "./routes.ts";

export interface InfoPaneProps {
	bot: Bot | undefined;
	view: PaneView | "closed";
	/** The routine open in the editor, for /bots/<id>/routines/<routineId>. */
	routineId?: string;
}

type Tab = "details" | "library" | "computer";

const TAB_OF: Record<PaneView, Tab> = {
	details: "details",
	settings: "details",
	routines: "details",
	"routine-new": "details",
	memory: "library",
	library: "library",
	computer: "computer",
};

/** The right column for a bot. Closed, it keeps its place in the grid at zero width so it can slide open. */
export function InfoPane({ bot, view, routineId }: InfoPaneProps) {
	const store = useStore();
	const closed = view === "closed";
	const tab = closed ? "details" : TAB_OF[view];
	// A routine open for editing gets the pane to itself: its own header, no avatar or tabs above the form.
	const editingRoutine = view === "routine-new" || (view === "routines" && routineId !== undefined);
	return (
		<aside
			className="kb-pane"
			aria-label="Conversation details"
			data-ref="info-pane"
			data-closed={closed ? "" : undefined}
			aria-hidden={closed}
			// Closed, its controls leave the tab order too.
			inert={closed}
		>
			<header className="kb-pane__top" data-ref="info-pane-top">
				<span style={{ display: "flex", gap: 8 }} data-ref="info-pane-actions">
					<IconButton
						label="Bot settings"
						icon={<Settings size={16} strokeWidth={1.75} />}
						onClick={() => bot && navigate(`/bots/${encodeURIComponent(bot.id)}/settings?edit=1`)}
					/>
					<IconButton
						label="Share"
						icon={<Share size={16} strokeWidth={1.75} />}
						onClick={() => bot && void exportRecipe(store, bot)}
					/>
					<IconButton
						label="Close"
						icon={<X size={16} strokeWidth={1.75} />}
						onClick={() => bot && navigate({ name: "bot", botId: bot.id, pane: "closed" })}
					/>
				</span>
			</header>
			{bot && (
				<div className="kb-pane__scroll">
					{!editingRoutine && <PaneHead bot={bot} />}
					{!editingRoutine && (
						<div className="kb-pane__tabs">
							<Tabs
								label="Conversation details"
								value={tab}
								onValueChange={(next) => navigate({ name: "bot", botId: bot.id, pane: next as Tab })}
								listClassName="kb-pane__tablist"
								refs={{ list: "info-tabs", active: "info-tab-active", inactive: "info-tab" }}
								items={[
									{ value: "details", label: "Details" },
									{ value: "library", label: "Library" },
									{
										value: "computer",
										// While it records its tab, a red dot says so from the other tabs.
										label:
											bot.recordingSince !== undefined ? (
												<span className="kb-pane__tab-recording">
													Computer <span className="kb-tab-recording__dot" aria-label="recording" />
												</span>
											) : (
												"Computer"
											),
									},
								]}
							/>
						</div>
					)}
					<div className="kb-pane__panel" role="tabpanel" data-ref="info-tabpanel">
						{editingRoutine && <RoutineEditor bot={bot} routineId={view === "routine-new" ? undefined : routineId} />}
						{tab === "details" && !editingRoutine && <Details bot={bot} />}
						{view === "memory" && <MemoryViewer bot={bot} />}
						{view === "library" && <PaneLibrary bot={bot} />}
						{/* The list's end, as measured: a 1 px marker after the content. */}
						{view === "library" && <div className="kb-pane__end" aria-hidden />}
						{tab === "computer" && <ComputerPane bot={bot} />}
					</div>
				</div>
			)}
		</aside>
	);
}

function PaneHead({ bot }: { bot: Bot }) {
	const store = useStore();
	const toast = useToast();
	const [name, setName] = useState(bot.name);
	useEffect(() => setName(bot.name), [bot.name]);
	const save = async () => {
		const trimmed = name.trim();
		if (!trimmed || trimmed === bot.name) return setName(bot.name);
		try {
			const next = await store.api.updateBot({ botId: bot.id, name: trimmed });
			store.set<BotList>(
				BOTS,
				(list) => list && { ...list, bots: list.bots.map((b) => (b.id === next.id ? next : b)) },
			);
		} catch (error) {
			// Another bot has the name: say so and keep the old one.
			if (!(error instanceof ApiError && error.code === "name_taken")) throw error;
			setName(bot.name);
			toast({ text: error.message });
		}
	};
	return (
		<div>
			<div className="kb-pane__head">
				{/* Pointing at the avatar says it edits it: a tinted cover with a pencil, and "Edit avatar". Pressed, it
				    opens the avatar popover; the rest of the bot's settings are behind the pane's settings button. */}
				<AvatarPopover
					bot={bot}
					trigger={
						<button type="button" className="kb-pane__avatar" data-avatar-box="" aria-label="Edit avatar">
							<BotAvatar bot={bot} size={64} pointerArea=".kb-pane" />
							<span className="kb-pane__avatar-edit" aria-hidden>
								<Pencil size={20} />
							</span>
						</button>
					}
				/>
				<input
					className="kb-pane__name"
					aria-label="Bot name"
					placeholder="Name"
					value={name}
					onChange={(event) => setName(event.target.value)}
					onBlur={() => void save()}
					onKeyDown={(event) => {
						if (event.key === "Enter") event.currentTarget.blur();
						if (event.key === "Escape") setName(bot.name);
					}}
				/>
			</div>
		</div>
	);
}

function Details({ bot }: { bot: Bot }) {
	const store = useStore();
	const update = async (patch: Partial<Pick<Bot, "model" | "approvals">>) => {
		const next = await store.api.updateBot({ botId: bot.id, ...patch });
		store.set<BotList>(BOTS, (list) => list && { ...list, bots: list.bots.map((b) => (b.id === next.id ? next : b)) });
	};
	return (
		<div className="kb-pane__stack" data-ref="empty-text">
			<RoutineList bot={bot} />
			<section className="kb-group" data-ref="settings-group">
				<div className="kb-group__title">Settings</div>
				<ul className="kb-group__list">
					<li className="kb-group__row">
						<span>Model</span>
						<ModelPicker
							thinking
							dataRef="settings-control"
							value={bot.model}
							onChange={(model) => model && void update({ model })}
						/>
					</li>
					<li className="kb-group__row">
						<span>Approvals</span>
						<Select
							label="Approvals"
							value={bot.approvals}
							onValueChange={(approvals) => void update({ approvals: approvals as Bot["approvals"] })}
							options={[
								{ value: "default", label: "Default" },
								{ value: "ask", label: "Ask" },
								{ value: "auto", label: "Auto" },
								{ value: "never", label: "Never ask" },
							]}
						/>
					</li>
				</ul>
			</section>
		</div>
	);
}
