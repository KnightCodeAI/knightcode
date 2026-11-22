// The WebSocket endpoints of bots-api on the node HTTP server: an upgrade to a path that names a socket is handed to
// `ws` and served; any other upgrade is refused. The UI's socket (`/api/socket`), a bot's own socket
// (`/api/bots/<id>/socket`) and a computer screen (`/api/computer/screen/<token>`, binary VNC frames) are served here;
// the desktop link joins with the desktop sign-in in phase 3b.
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { type DesktopLinkDeps, desktopLink, type Screens } from "@knightcode/bots-adapters";
import { WebSocketServer, type WebSocket } from "ws";
import { type BotSocketDependencies, botSocket, type ServerSocket } from "./bot-socket.ts";
import { type UiSocketDependencies, uiSocket } from "./ui-socket.ts";

/** A browser's frames are small JSON; a larger one is refused rather than buffered. */
const MAX_FRAME_BYTES = 1024 * 1024;

export interface SocketDependencies {
	bot: BotSocketDependencies;
	ui: UiSocketDependencies;
	screens: Screens;
	desktop: DesktopLinkDeps;
}

type Served = { message(text: string): Promise<void>; closed(): void };

/** Serves the socket endpoints on `server`. Returns a function that closes every open socket. */
export function serveSockets(server: Server, dependencies: SocketDependencies): () => void {
	const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
	server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
		const path = (request.url ?? "").split("?")[0]!;
		const screen = /^\/api\/computer\/screen\/([^/]+)$/.exec(path);
		if (screen) return void serveScreen(wss, dependencies.screens, screen[1]!, request, socket, head);
		// The desktop app's computer link: its ticket comes in the first frame and must name this account.
		const desktop = /^\/api\/desktop\/([^/]+)\/link$/.exec(path);
		if (desktop) {
			const accountId = decodeURIComponent(desktop[1]!);
			wss.handleUpgrade(request, socket, head, (ws: WebSocket) => {
				const link = desktopLink(dependencies.desktop, accountId, { send: (text) => ws.send(text), close: (code, reason) => ws.close(code, reason) });
				let queue = Promise.resolve();
				ws.on("message", (data) => {
					queue = queue.then(() => link.message(data.toString())).catch((error: unknown) => console.error("desktop frame failed", error));
				});
				ws.on("close", () => link.closed());
				ws.on("error", () => link.closed());
			});
			return;
		}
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

/** A computer screen: its token is checked and its hold taken before the upgrade, so a refusal is a plain status. */
function serveScreen(
	wss: WebSocketServer,
	screens: Screens,
	token: string,
	request: IncomingMessage,
	socket: Duplex,
	head: Buffer,
): void {
	screens
		.open(token)
		.then((opening) => {
			if ("status" in opening) {
				socket.end(`HTTP/1.1 ${opening.status} ${opening.reason}\r\nConnection: close\r\n\r\n`);
				return;
			}
			wss.handleUpgrade(request, socket, head, (ws: WebSocket) => {
				const session = opening.attach({
					send: (data) => ws.send(data),
					close: (code, reason) => ws.close(code, reason),
				});
				ws.on("message", (data, isBinary) =>
					session.message(isBinary ? new Uint8Array(data as Buffer) : data.toString()),
				);
				ws.on("close", () => session.closed());
				ws.on("error", () => session.closed());
			});
		})
		.catch((error: unknown) => {
			console.error("computer screen", error);
			socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
		});
}
