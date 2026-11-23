// The computer supervisor (spec section 7, self-hosting): the one process with the Docker socket. It runs each computer
// as its own container from the computer image (apps/bots/computer), on a network of its own so computers never reach
// each other or the server's services, with CPU, memory and process limits and no raw sockets. bots-api and
// bots-worker never touch Docker: they ask the supervisor, behind its token, to start, check and remove a computer, and
// reach the computer's bridge through it (HTTP and the env WebSocket). The bridge keeps its own token check, and the
// image keeps its own egress rules (netguard: no mail ports, no private ranges, no mining pools).
import { createHash, timingSafeEqual } from "node:crypto";
import http from "node:http";
import net from "node:net";
import type { Duplex } from "node:stream";
import { type Engine, expectStatus } from "./engine.ts";

/** What the supervisor runs on. */
export interface SupervisorOptions {
	engine: Engine;
	/** The bearer token bots-api and bots-worker send. */
	token: string;
	/** The computer image. */
	image: string;
	/** This supervisor's own container, joined to each computer's network to reach its bridge. */
	self: string;
	limits: { cpus: number; memoryMb: number; pids: number };
	/** The bridge's port in the computer: 8080, or a test's fake bridge. */
	bridgePort?: number;
}

/** The supervisor's HTTP server, not yet listening. */
export function createSupervisor(options: SupervisorOptions): http.Server {
	const bridgePort = options.bridgePort ?? 8080;
	const server = http.createServer((request, response) => {
		void serve(options, bridgePort, request, response).catch((error: unknown) => {
			if (response.headersSent) response.destroy();
			else send(response, 500, { error: error instanceof Error ? error.message : String(error) });
		});
	});
	server.on("upgrade", (request: http.IncomingMessage, socket: Duplex, head: Buffer) => {
		void upgrade(options, bridgePort, request, socket, head).catch(() => socket.destroy());
	});
	return server;
}

/** `/computers/<name>`, and `/computers/<name>/bridge/<path>` for the computer's bridge. */
const ROUTE = /^\/computers\/([^/]+)(?:\/bridge(\/.*))?$/;

async function serve(
	options: SupervisorOptions,
	bridgePort: number,
	request: http.IncomingMessage,
	response: http.ServerResponse,
): Promise<void> {
	const url = new URL(request.url ?? "/", "http://supervisor");
	if (url.pathname === "/health") return send(response, 200, { ok: true });
	if (!authorized(options, request)) return send(response, 401, { error: "unauthorized" });
	const route = ROUTE.exec(url.pathname);
	if (!route) return send(response, 404, { error: "not found" });
	const id = containerOf(decodeURIComponent(route[1]!));
	if (route[2] !== undefined) {
		const address = await bridgeAddress(options, id);
		if (!address) return send(response, 409, { error: "the computer is not running" });
		return proxy(request, response, address, bridgePort, `${route[2]}${url.search}`);
	}
	switch (request.method) {
		case "GET":
			return send(response, 200, { running: (await bridgeAddress(options, id)) !== undefined });
		case "PUT":
			await start(options, id, decodeURIComponent(route[1]!), environmentOf(await readJson(request)));
			return send(response, 200, { running: true });
		case "DELETE":
			await remove(options, id);
			return send(response, 200, { running: false });
		default:
			return send(response, 405, { error: "method not allowed" });
	}
}

function authorized(options: SupervisorOptions, request: http.IncomingMessage): boolean {
	const given = Buffer.from(request.headers.authorization ?? "");
	const expected = Buffer.from(`Bearer ${options.token}`);
	return given.length === expected.length && timingSafeEqual(given, expected);
}

/** A container and network name Docker accepts, stable per computer (computer names hold `:`). */
export function containerOf(computer: string): string {
	return `kcb-${createHash("sha256").update(computer).digest("hex").slice(0, 20)}`;
}

/**
 * The host interface of a computer's network: `kcb-` and 11 hex digits, within Linux's 15 characters. The host firewall
 * (infra/bots/computer-firewall.sh) matches every computer's traffic by this prefix.
 */
export const bridgeOf = (id: string) => id.slice(0, 15);

/** Wire input: the computer's environment, from a caller holding the token. */
function environmentOf(body: unknown): string[] {
	const env = (body as { env?: unknown } | undefined)?.env ?? {};
	if (typeof env !== "object" || env === null) throw new Error("env must be an object");
	return Object.entries(env).map(([name, value]) => {
		if (!/^[A-Z_][A-Z0-9_]*$/.test(name) || typeof value !== "string") throw new Error(`bad environment entry ${name}`);
		return `${name}=${value}`;
	});
}

/** Starts the computer; a running one is left as it is, a stopped leftover is replaced by a fresh one. */
async function start(options: SupervisorOptions, id: string, computer: string, env: string[]): Promise<void> {
	const { engine } = options;
	const existing = await engine.call("GET", `/containers/${id}/json`);
	if (existing.status === 200 && (existing.body as { State?: { Running?: boolean } }).State?.Running) return;
	if (existing.status === 200)
		expectStatus(
			await engine.call("DELETE", `/containers/${id}?force=true`),
			"removing the stopped computer",
			204,
			404,
		);
	await ensureNetwork(options, id, computer);
	const created = await engine.call("POST", `/containers/create?name=${id}`, {
		Image: options.image,
		Env: env,
		Labels: { "dev.knightcode.bots.computer": computer },
		HostConfig: {
			NetworkMode: id,
			NanoCpus: Math.round(options.limits.cpus * 1e9),
			Memory: options.limits.memoryMb * 1024 * 1024,
			PidsLimit: options.limits.pids,
			// Chrome needs more shared memory than Docker's 64 MB.
			ShmSize: 1024 * 1024 * 1024,
			// The bridge starts many processes; an init reaps the ones whose parents went first.
			Init: true,
			// Raw sockets would go around the image's egress guard, which sees only connect().
			CapDrop: ["NET_RAW", "MKNOD"],
			SecurityOpt: ["no-new-privileges"],
		},
	});
	expectStatus(created, "creating the computer", 201);
	expectStatus(await engine.call("POST", `/containers/${id}/start`), "starting the computer", 204, 304);
}

/**
 * The computer's own network, joined by the supervisor. ponytail: one bridge network per computer keeps computers apart;
 * Docker's default address pools allow about 30 networks, so a server with more computers widens them in daemon.json.
 */
async function ensureNetwork(options: SupervisorOptions, id: string, computer: string): Promise<void> {
	const { engine } = options;
	if ((await engine.call("GET", `/networks/${id}`)).status === 404) {
		const created = await engine.call("POST", "/networks/create", {
			Name: id,
			Driver: "bridge",
			Options: { "com.docker.network.bridge.name": bridgeOf(id) },
			Labels: { "dev.knightcode.bots.computer": computer },
		});
		expectStatus(created, "creating the computer's network", 201, 409);
	}
	const joined = await engine.call("POST", `/networks/${id}/connect`, { Container: options.self });
	const already = /already exists|already attached/i.test(
		(joined.body as { message?: string } | undefined)?.message ?? "",
	);
	if (!already) expectStatus(joined, "joining the computer's network", 200);
}

/** Removes the computer and its network; a computer that is already gone is fine. */
async function remove(options: SupervisorOptions, id: string): Promise<void> {
	const { engine } = options;
	expectStatus(await engine.call("DELETE", `/containers/${id}?force=true`), "removing the computer", 204, 404);
	await engine.call("POST", `/networks/${id}/disconnect`, { Container: options.self, Force: true });
	expectStatus(await engine.call("DELETE", `/networks/${id}`), "removing the computer's network", 204, 404);
}

/** The running computer's address on its own network; undefined when it is not running. */
async function bridgeAddress(options: SupervisorOptions, id: string): Promise<string | undefined> {
	const inspected = await options.engine.call("GET", `/containers/${id}/json`);
	if (inspected.status !== 200) return undefined;
	const container = inspected.body as {
		State?: { Running?: boolean };
		NetworkSettings?: { Networks?: Record<string, { IPAddress?: string }> };
	};
	if (!container.State?.Running) return undefined;
	return container.NetworkSettings?.Networks?.[id]?.IPAddress || undefined;
}

/** Hop-by-hop and supervisor-only headers stay here; the bridge checks its own token. */
const DROPPED = new Set(["authorization", "host", "connection", "keep-alive", "transfer-encoding", "upgrade"]);

function proxy(
	request: http.IncomingMessage,
	response: http.ServerResponse,
	address: string,
	port: number,
	path: string,
): void {
	const headers = Object.fromEntries(Object.entries(request.headers).filter(([name]) => !DROPPED.has(name)));
	const upstream = http.request({ host: address, port, method: request.method, path, headers }, (answer) => {
		response.writeHead(answer.statusCode ?? 502, answer.headers);
		answer.pipe(response);
	});
	upstream.on("error", () => {
		if (response.headersSent) response.destroy();
		else send(response, 502, { error: "the computer's bridge is unreachable" });
	});
	request.pipe(upstream);
}

/** A WebSocket to the bridge (the env channel): the upgrade request is replayed to it, then bytes flow both ways. */
async function upgrade(
	options: SupervisorOptions,
	bridgePort: number,
	request: http.IncomingMessage,
	socket: Duplex,
	head: Buffer,
): Promise<void> {
	if (!authorized(options, request)) return void socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
	const url = new URL(request.url ?? "/", "http://supervisor");
	const route = ROUTE.exec(url.pathname);
	if (!route || route[2] === undefined) return void socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
	const address = await bridgeAddress(options, containerOf(decodeURIComponent(route[1]!)));
	if (!address) return void socket.end("HTTP/1.1 409 Conflict\r\n\r\n");
	const upstream = net.connect(bridgePort, address, () => {
		const lines = [`${request.method} ${route[2]}${url.search} HTTP/1.1`, `Host: ${address}:${bridgePort}`];
		for (let i = 0; i < request.rawHeaders.length; i += 2) {
			const name = request.rawHeaders[i]!;
			if (!/^(authorization|host)$/i.test(name)) lines.push(`${name}: ${request.rawHeaders[i + 1]}`);
		}
		upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
		if (head.length) upstream.write(head);
		upstream.pipe(socket);
		socket.pipe(upstream);
	});
	upstream.on("error", () => socket.destroy());
	socket.on("error", () => upstream.destroy());
}

/** Wire input, capped: the start request's body. */
async function readJson(request: http.IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request as AsyncIterable<Buffer>) {
		size += chunk.length;
		if (size > 64 * 1024) throw new Error("request too large");
		chunks.push(chunk);
	}
	return size ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

function send(response: http.ServerResponse, status: number, body: unknown): void {
	response.writeHead(status, { "content-type": "application/json" });
	response.end(JSON.stringify(body));
}
