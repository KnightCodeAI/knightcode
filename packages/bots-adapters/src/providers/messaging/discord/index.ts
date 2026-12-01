// Discord: one KnightCode Bots app for everyone (DISCORD_BOT_TOKEN). Messages arrive over Discord's gateway, a
// WebSocket one process holds (the others wait on a database lock, so each message is heard once); replies go out
// through its REST API. A direct message's chat is `dm:<user id>` (its DM channel is kept as the chat's address); a
// server channel's is its channel id, and there the app answers only when mentioned unless the owner chose Listen.
import {
	type ChannelDelivery,
	type ChannelLink,
	type ChannelOutbound,
	type ChannelSender,
	type ChatAppMessage,
	chatAddress,
	splitMarkdown,
} from "@knightcode/bots-core/channels";
import type { Database } from "@knightcode/bots-ports";
import WebSocket from "ws";

export interface DiscordConfig {
	token: string;
	/** Tests and development: the REST API and the gateway's address. */
	apiUrl?: string;
	gatewayUrl?: string;
}

/** Discord's longest message. */
const LIMIT = 2_000;
/** GUILDS, GUILD_MESSAGES, DIRECT_MESSAGES, MESSAGE_CONTENT. */
const INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

type DiscordMessage = {
	id: string;
	channel_id: string;
	guild_id?: string;
	author: { id: string; bot?: boolean; username?: string };
	content: string;
	mentions?: { id: string }[];
	referenced_message?: { author?: { id: string } } | null;
};

export function discord(config: DiscordConfig, database: Database) {
	const api = config.apiUrl ?? "https://discord.com/api/v10";
	const headers = { authorization: `Bot ${config.token}`, "content-type": "application/json" };
	let self: string | undefined;

	/** The channel to post in: a server channel's own id, or the DM channel of `dm:<user>` (opened when unknown). */
	const channelOf = async (externalChat: string): Promise<string> => {
		if (!externalChat.startsWith("dm:")) return externalChat;
		const kept = await chatAddress<{ channelId?: string }>(database, "discord", externalChat);
		if (kept?.channelId) return kept.channelId;
		const opened = await fetch(`${api}/users/@me/channels`, {
			method: "POST",
			headers,
			body: JSON.stringify({ recipient_id: externalChat.slice(3) }),
		});
		if (!opened.ok) throw new Error(`Discord answered ${opened.status} opening a DM`);
		return ((await opened.json()) as { id: string }).id;
	};

	const post = async (channel: string, body: Record<string, unknown>) =>
		fetch(`${api}/channels/${channel}/messages`, { method: "POST", headers, body: JSON.stringify(body) });

	const sender: ChannelSender = {
		async send(link: ChannelLink, message: ChannelOutbound): Promise<ChannelDelivery> {
			let channel: string;
			try {
				channel = await channelOf(link.externalChat);
			} catch (error) {
				return { ok: false, error: String(error), retryable: true };
			}
			let first: string | undefined;
			for (const [index, piece] of (message.text.trim() ? splitMarkdown(message.text, LIMIT) : []).entries()) {
				const response = await post(channel, {
					content: piece,
					// Never pings @everyone or roles from a bot's words.
					allowed_mentions: { parse: [] },
					...(index === 0 && message.replyTo
						? { message_reference: { message_id: message.replyTo, fail_if_not_exists: false } }
						: {}),
				});
				if (!response.ok)
					return {
						ok: false,
						error: `Discord answered ${response.status}`,
						retryable: response.status >= 500 || response.status === 429,
					};
				first ??= ((await response.json()) as { id?: string }).id;
			}
			for (const image of message.images ?? []) {
				const form = new FormData();
				form.set(
					"payload_json",
					JSON.stringify({ content: image.alt.slice(0, LIMIT), allowed_mentions: { parse: [] } }),
				);
				form.set("files[0]", new Blob([image.png as BlobPart], { type: "image/png" }), image.name);
				const sent = await fetch(`${api}/channels/${channel}/messages`, {
					method: "POST",
					headers: { authorization: headers.authorization },
					body: form,
				}).catch(() => undefined);
				if (!sent?.ok)
					await post(channel, { content: image.fallback.slice(0, LIMIT), allowed_mentions: { parse: [] } }).catch(
						() => undefined,
					);
			}
			return { ok: true, ...(first ? { messageId: first } : {}) };
		},
	};

	/** One gateway message as a chat app message; undefined for the app's own or another bot's unaddressed ones. */
	const inbound = (message: DiscordMessage): ChatAppMessage | undefined => {
		if (!message.content || message.author.id === self) return undefined;
		const group = Boolean(message.guild_id);
		const mentioned =
			(message.mentions ?? []).some((user) => user.id === self) || message.referenced_message?.author?.id === self;
		// Other bots are heard in a server channel only when they name this one, so two bots cannot talk forever.
		if (message.author.bot && !mentioned) return undefined;
		const dm = `dm:${message.author.id}`;
		return {
			channel: "discord",
			externalChat: group ? message.channel_id : dm,
			externalUser: message.author.id,
			text: self ? message.content.replaceAll(`<@${self}>`, "").replaceAll(`<@!${self}>`, "").trim() : message.content,
			messageId: message.id,
			group,
			directChat: dm,
			...(group ? { mentioned } : { address: { channelId: message.channel_id } }),
		};
	};

	/**
	 * Holds the gateway connection while `holding()` stays true, handing each message to `deliver`; reconnects (resuming
	 * where Discord allows) until `stop` is called.
	 */
	const listen = (deliver: (message: ChatAppMessage) => Promise<void>) => {
		let socket: WebSocket | undefined;
		let heartbeat: NodeJS.Timeout | undefined;
		let sequence: number | null = null;
		let session: { id: string; resume: string } | undefined;
		let stopped = false;
		let acked = true;
		const connect = async () => {
			if (stopped) return;
			const url =
				session?.resume ??
				config.gatewayUrl ??
				(
					(await (
						await fetch(`${api}/gateway/bot`, { headers }).catch(() => undefined)
					)
						?.json()
						.catch(() => undefined)) as { url?: string } | undefined
				)?.url ??
				"wss://gateway.discord.gg";
			socket = new WebSocket(`${url}/?v=10&encoding=json`);
			socket.on("message", (raw) => {
				const payload = JSON.parse(String(raw)) as { op: number; d: unknown; s: number | null; t: string | null };
				if (payload.s !== null) sequence = payload.s;
				if (payload.op === 10) {
					const every = (payload.d as { heartbeat_interval: number }).heartbeat_interval;
					clearInterval(heartbeat);
					acked = true;
					heartbeat = setInterval(() => {
						// No answer to the last heartbeat: the connection is dead; reconnect.
						if (!acked) return socket?.terminate();
						acked = false;
						socket?.send(JSON.stringify({ op: 1, d: sequence }));
					}, every);
					socket?.send(
						JSON.stringify(
							session
								? { op: 6, d: { token: config.token, session_id: session.id, seq: sequence } }
								: {
										op: 2,
										d: {
											token: config.token,
											intents: INTENTS,
											properties: { os: "linux", browser: "knightcode-bots", device: "knightcode-bots" },
										},
									},
						),
					);
				} else if (payload.op === 11) acked = true;
				else if (payload.op === 1) socket?.send(JSON.stringify({ op: 1, d: sequence }));
				else if (payload.op === 7) socket?.close(4000);
				else if (payload.op === 9) {
					// A session that cannot be resumed: identify afresh.
					if (!payload.d) session = undefined;
					socket?.close(4000);
				} else if (payload.op === 0 && payload.t === "READY") {
					const ready = payload.d as { session_id: string; resume_gateway_url: string; user: { id: string } };
					self = ready.user.id;
					session = { id: ready.session_id, resume: ready.resume_gateway_url };
				} else if (payload.op === 0 && payload.t === "MESSAGE_CREATE") {
					const message = inbound(payload.d as DiscordMessage);
					if (message) void deliver(message).catch((error: unknown) => console.error("discord: message", error));
				}
			});
			socket.on("close", (code) => {
				clearInterval(heartbeat);
				// Authentication failed or the intents are not allowed: retrying cannot help.
				if (code === 4004 || code === 4014) {
					console.error(
						`discord: the gateway refused the app (${code}); check the token and the Message Content intent`,
					);
					return;
				}
				if (!stopped) setTimeout(() => void connect(), 2_000);
			});
			socket.on("error", (error) => console.error("discord: gateway", error.message));
		};
		void connect();
		return () => {
			stopped = true;
			clearInterval(heartbeat);
			socket?.close(1000);
		};
	};

	return {
		sender,
		/** Tells a chat something outside a bot's thread ("send your code", "Linked"). */
		notice: async (externalChat: string, text: string) => {
			await post(await channelOf(externalChat), { content: text.slice(0, LIMIT), allowed_mentions: { parse: [] } });
		},
		listen,
		/** For tests: a gateway message as the routing sees it. */
		inbound,
	};
}

export type Discord = ReturnType<typeof discord>;
