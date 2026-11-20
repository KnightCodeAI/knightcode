// The WebSocket endpoints of bots-api on the node HTTP server: an upgrade to a path that names a socket is handed to
// `ws` and served; any other upgrade is refused. The UI's socket (`/api/socket`) and a bot's own socket
// (`/api/bots/<id>/socket`) are served here; the desktop link joins with the desktop sign-in in phase 3b.
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { type BotSocketDependencies, botSocket, type ServerSocket } from "./bot-socket.ts";
import { type UiSocketDependencies, uiSocket } from "./ui-socket.ts";

/** A browser's frames are small JSON; a larger one is refused rather than buffered. */
const MAX_FRAME_BYTES = 1024 * 1024;

export interface SocketDependencies {
	bot: BotSocketDependencies;
	ui: UiSocketDependencies;
}

type Served = { message(text: string): Promise<void>; closed(): void };

/** Serves the socket endpoints on `server`. Returns a function that closes every open socket. */
export function serveSockets(server: Server, dependencies: SocketDependencies): () => void {
	const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
	server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
		const path = (request.url ?? "").split("?")[0]!;
		const bot = /^\/api\/bots\/([^/]+)\/socket$/.exec(path);
		let serve: ((socket: ServerSocket) => Served) | undefined;
		if (path === "/api/socket") serve = (client) => uiSocket(client, dependencies.ui);
		else if (bot) {
			const botId = decodeURIComponent(bot[1]!);
			serve = (client) => botSocket(client, botId, dependencies.bot);
		}
		if (!serve) {
			socket.destroy();
			return;
		}
		const start = serve;
		wss.handleUpgrade(request, socket, head, (ws: WebSocket) => {
			const served = start({ send: (text) => ws.send(text), close: (code, reason) => ws.close(code, reason) });
			// Frames are handled one at a time, in order, as the protocol expects (a submit after its subscribe).
			let queue = Promise.resolve();
			ws.on("message", (data, isBinary) => {
				if (isBinary) return;
				const text = data.toString();
				queue = queue.then(() => served.message(text)).catch((error: unknown) => console.error("socket frame failed", error));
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
