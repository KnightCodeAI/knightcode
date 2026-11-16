// The exchange between this bot and another, as the reference shows it: a sheet over the chat with their messages as
// a read-only transcript, a "Close Chat" button where the composer was, and "A ⇄ B" in the header.
import type { Bot, Entry } from "@knightcode/bots-protocol";
import { ArrowLeftRight } from "../icons/index.ts";
import { useEffect, useMemo, useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { setQueryParam } from "../shell/routes.ts";
import { useResource } from "../state/store.ts";
import { PeerAvatar } from "./BotMessageRow.tsx";
import { formatStamp, layoutEntries } from "./layout.ts";
import { type ChatActions, Message } from "./Message.tsx";

/** The exchange a row's entry belongs to, shared by the header and the sheet. */
function useExchange(botId: string, entryId: string) {
	return useResource(`exchange:${botId}:${entryId}`, (api) => api.getExchange({ botId, entryId })).data;
}

/** Read only: nothing in the sheet acts. */
const NO_ACTIONS = {} as ChatActions;

/** The header while an exchange is open: both bots, an arrow between. */
export function ExchangeHeader({ bot, entryId, bots }: { bot: Bot; entryId: string; bots: ReadonlyMap<string, Bot> }) {
	const exchange = useExchange(bot.id, entryId);
	const peer = exchange ? bots.get(exchange.peerBotId) : undefined;
	const peerName = peer?.name ?? "Bot";
	return (
		<div role="group" data-ref="chat-header" style={{ display: "flex", justifyContent: "center", minWidth: 0 }}>
			<div
				role="heading"
				aria-level={2}
				aria-label={`Bot exchange between ${bot.name} and ${peerName}`}
				className="kb-identity kb-exchange-head"
				data-ref="exchange-header"
			>
				<span className="kb-exchange-head__participant">
					<PeerAvatar bot={bot} size={24} />
					<span className="kb-identity__name">{bot.name}</span>
				</span>
				{/* The reference's "exchange tail": the bot's pill stays, "⇄ peer" grows out of it (and back in on close,
				    chat.css), once the peer is known so the whole tail arrives at once. */}
				{exchange && (
					<span className="kb-exchange-head__tail">
						<span className="kb-exchange-head__tail-inner">
							<span className="kb-exchange-head__arrow" aria-hidden="true">
								<ArrowLeftRight size={16} strokeWidth={2} />
							</span>
							<span className="kb-exchange-head__participant">
								<PeerAvatar bot={peer} size={24} />
								<span className="kb-identity__name" title={peerName}>
									{peerName}
								</span>
							</span>
						</span>
					</span>
				)}
			</div>
		</div>
	);
}

/** The sheet over the transcript and composer. Escape or Close Chat closes it. */
export function ExchangeSheet({
	botId,
	entryId,
	bots,
}: {
	botId: string;
	entryId: string;
	bots: ReadonlyMap<string, Bot>;
}) {
	const exchange = useExchange(botId, entryId);
	const [closing, setClosing] = useState(false);
	const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
	const close = () => (reducedMotion ? setQueryParam("exchange", null) : setClosing(true));
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => event.key === "Escape" && close();
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	});
	// Each message as a bot's bubble, its name over the first of a run, its face beside the last (as in a group).
	const rows = useMemo(
		() =>
			layoutEntries(
				(exchange?.messages ?? []).map((message, index): Entry => ({
					kind: "message",
					id: `exchange-${index}`,
					role: "assistant",
					botId: message.from,
					text: message.text,
					createdAt: message.createdAt,
				})),
			),
		[exchange],
	);
	return (
		<section
			className="kb-exchange-sheet"
			aria-label="Bot exchange"
			data-closing={closing ? "" : undefined}
			data-ref="exchange-sheet"
			onAnimationEnd={(event) => closing && event.target === event.currentTarget && setQueryParam("exchange", null)}
		>
			<div className="kb-transcript kb-exchange-sheet__messages" role="log" aria-label="Bot exchange transcript">
				<div className="kb-transcript__inner">
					{exchange && rows.length === 0 && <p className="kb-exchange-sheet__empty">No messages from this agent yet</p>}
					{rows.map((row) =>
						row.kind === "day" ? (
							<div key={row.key} className="kb-entry">
								<div className="kb-day">
									<time dateTime={new Date(row.at).toISOString()}>{formatStamp(row.at)}</time>
								</div>
							</div>
						) : (
							<Message
								key={row.key}
								entry={row.entry}
								place={row.place}
								bots={bots}
								botId={botId}
								actions={NO_ACTIONS}
								readOnly
							/>
						),
					)}
				</div>
			</div>
			<div className="kb-exchange-sheet__fade" aria-hidden="true" />
			<div className="kb-exchange-sheet__footer">
				<Button className="kb-exchange-sheet__close" onClick={close}>
					Close Chat
				</Button>
			</div>
		</section>
	);
}
