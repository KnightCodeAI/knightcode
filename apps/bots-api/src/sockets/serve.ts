// The WebSocket endpoints of bots-api on the node HTTP server: an upgrade to a path that names a socket is handed to
// `ws` and served; any other upgrade is refused. Phase 2 serves the bot socket; the UI hub and the desktop link join
// in phase 3a, on the same server.
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { type BotSocketDependencies, botSocket } from "./bot-socket.ts";

/** A browser's frames are small JSON; a larger one is refused rather than buffered. */
const MAX_FRAME_BYTES = 1024 * 1024;

/** Serves the socket endpoints on `server`. Returns a function that closes every open socket. */
export function serveSockets(server: Server, dependencies: BotSocketDependencies): () => void {
	const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
	server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
		const bot = /^\/api\/bots\/([^/?]+)\/socket(?:\?|$)/.exec(request.url ?? "");
		if (!bot) {
			socket.destroy();
			return;
		}
		const botId = decodeURIComponent(bot[1]!);
		wss.handleUpgrade(request, socket, head, (ws: WebSocket) => {
			const served = botSocket(
				{ send: (text) => ws.send(text), close: (code, reason) => ws.close(code, reason) },
				botId,
				dependencies,
			);
			ws.on("message", (data, isBinary) => {
				if (isBinary) return;
				void served.message(data.toString());
			});
			ws.on("close", () => served.closed());
			ws.on("error", () => served.closed());
		});
	});
	return () => {
		for (const client of wss.clients) client.close(1001, "server stopping");
		wss.close();
	};
}
