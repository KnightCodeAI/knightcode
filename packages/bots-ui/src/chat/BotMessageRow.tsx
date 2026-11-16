// Bot-to-bot rows, as the reference draws them: a centered line, "Messaged" / "Message from" / "2 messages with", then
// a chip per bot (avatar + name). A chip opens the exchange between the bots over the chat, read-only.
import type { Bot } from "@knightcode/bots-protocol";
import { BotAvatarView } from "../avatar/BotAvatarView.tsx";
import { Menu, MenuItem } from "../primitives/Menu.tsx";
import { setQueryParam } from "../shell/routes.ts";
import type { BotMessageEntry } from "./layout.ts";

export type ExchangeSummary =
	| { kind: "single"; direction: "to" | "from"; peers: string[] }
	| { kind: "fanout"; peers: string[] }
	| { kind: "thread"; count: number; peers: string[] };

/** One message; one message to each of several bots; or anything else, counted. */
export function summarize(run: readonly BotMessageEntry[]): ExchangeSummary {
	const peers = [...new Set(run.map((entry) => entry.peerBotId))];
	if (run.length === 1) return { kind: "single", direction: run[0]!.direction, peers };
	if (run.every((entry) => entry.direction === "to") && peers.length >= 2 && run.length === peers.length)
		return { kind: "fanout", peers };
	return { kind: "thread", count: run.length, peers };
}

/** The words before the chips. */
export function summaryLabel(summary: ExchangeSummary): string {
	if (summary.kind === "thread") return `${summary.count} ${summary.count === 1 ? "message" : "messages"} with`;
	return summary.kind === "single" && summary.direction === "from" ? "Message from" : "Messaged";
}

/** The row for a run of consecutive bot messages. */
export function BotMessageRow({ run, bots }: { run: readonly BotMessageEntry[]; bots: ReadonlyMap<string, Bot> }) {
	const summary = summarize(run);
	// The exchange is every message with that bot; any of its rows opens it, so the latest one does.
	const open = (peer: string) => setQueryParam("exchange", run.findLast((entry) => entry.peerBotId === peer)!.id);
	const [first, second] = summary.peers;
	return (
		<div className="kb-event kb-event--exchange" data-ref="system-event">
			<span className="kb-event__label" data-ref="system-event-label">
				{summaryLabel(summary)}
			</span>
			{summary.peers.length > 2 ? (
				<PeersMenu peers={summary.peers} bots={bots} onOpen={open} />
			) : (
				<>
					<PeerChip bot={bots.get(first!)} id={first!} onOpen={open} />
					{second && (
						<>
							<span className="kb-event__label kb-event__label--tertiary">and</span>
							<PeerChip bot={bots.get(second)} id={second} onOpen={open} />
						</>
					)}
				</>
			)}
		</div>
	);
}

/** A bot's face, or an empty seat for a bot that is gone. */
export function PeerAvatar({ bot, size }: { bot: Bot | undefined; size: number }) {
	if (!bot) return <span className="kb-exchange-chip__blank" style={{ width: size, height: size }} />;
	return (
		<BotAvatarView
			shape={bot.avatar.shape}
			color={bot.avatar.color}
			size={size}
			isInteractive={false}
			isFollowingPointer={false}
		/>
	);
}

function PeerChip({ bot, id, onOpen }: { bot: Bot | undefined; id: string; onOpen: (peer: string) => void }) {
	const name = bot?.name ?? "Bot";
	return (
		<button
			type="button"
			className="kb-exchange-chip"
			aria-label={`Open exchange with ${name}`}
			title={name}
			onClick={(event) => {
				event.stopPropagation();
				onOpen(id);
			}}
		>
			<span className="kb-exchange-chip__avatar" aria-hidden="true">
				<PeerAvatar bot={bot} size={16} />
			</span>
			<span className="kb-exchange-chip__name">{name}</span>
		</button>
	);
}

/** Three or more bots: stacked faces and a count, opening the list. */
function PeersMenu({
	peers,
	bots,
	onOpen,
}: {
	peers: string[];
	bots: ReadonlyMap<string, Bot>;
	onOpen: (peer: string) => void;
}) {
	return (
		<Menu
			label="Bots in this exchange"
			align="center"
			trigger={
				<button type="button" className="kb-exchange-chip" aria-label={`${peers.length} Bots, show list`}>
					<span className="kb-exchange-chip__stack" aria-hidden="true">
						{peers.slice(0, 3).map((peer) => (
							<span key={peer} className="kb-exchange-chip__seat">
								<PeerAvatar bot={bots.get(peer)} size={16} />
							</span>
						))}
					</span>
					<span className="kb-exchange-chip__name">{peers.length} Bots</span>
				</button>
			}
		>
			{peers.map((peer) => (
				<MenuItem key={peer} icon={<PeerAvatar bot={bots.get(peer)} size={18} />} onSelect={() => onOpen(peer)}>
					{bots.get(peer)?.name ?? "Bot"}
				</MenuItem>
			))}
		</Menu>
	);
}
