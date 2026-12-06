// The older MCP transport (protocol 2024-11-05, "HTTP with SSE"), for servers that have not moved to Streamable HTTP:
// a GET opens a server-sent event stream whose first `endpoint` event names where to POST messages, and every answer
// comes back as a `message` event on that stream. The POST address must be on the server's own origin, so a server
// cannot send the client's token somewhere else.
import type { AuthProvider, McpFetch } from "../auth-provider.ts";
import {
	type JsonRpcMessage,
	McpAbortError,
	McpConnectionClosedError,
	parseJsonRpcMessage,
} from "../protocol/jsonrpc.ts";
import { consumeSseStream, McpAuthRequiredError, McpHttpError } from "./streamable-http.ts";
import {
	DEFAULT_MAX_MESSAGE_BYTES,
	type McpTransport,
	type McpTransportSendOptions,
	TransportEvents,
} from "./transport.ts";

const MAX_ERROR_BODY_BYTES = 8 * 1024;
/** How long the server has to name its message endpoint after the stream opens. */
const DEFAULT_ENDPOINT_TIMEOUT_MS = 15_000;

export interface SseTransportOptions {
	/** The server's SSE address (often ending in /sse). */
	url: string | URL;
	headers?: Record<string, string>;
	fetch?: McpFetch;
	authProvider?: AuthProvider;
	maxMessageBytes?: number;
	endpointTimeoutMs?: number;
}

export class SseTransport extends TransportEvents implements McpTransport {
	readonly url: URL;
	readonly options: Readonly<SseTransportOptions>;
	private fetch: McpFetch;
	private controller = new AbortController();
	private started = false;
	private closed = false;
	private endpoint: URL | undefined;

	constructor(options: SseTransportOptions) {
		super();
		this.options = Object.freeze({ ...options, headers: options.headers ? { ...options.headers } : undefined });
		this.url = new URL(options.url);
		const fetch = options.fetch ?? globalThis.fetch;
		// Called without a receiver, as the Streamable HTTP transport does (some runtimes reject a bound `this`).
		this.fetch = (input, init) => fetch(input, init);
	}

	/** The address messages are posted to, once the server named it. */
	get messageEndpoint(): URL | undefined {
		return this.endpoint;
	}

	/** Opens the stream and waits for the server to name its message endpoint. */
	async start(): Promise<void> {
		if (this.started) throw new Error("MCP SSE transport already started");
		if (this.closed) throw new McpConnectionClosedError();
		this.started = true;
		const response = await this.fetch(this.url, {
			method: "GET",
			headers: await this.headers({ accept: "text/event-stream" }),
			signal: this.controller.signal,
		});
		await check(response);
		const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
		if (type !== "text/event-stream" || !response.body) {
			await response.body?.cancel().catch(() => {});
			throw new McpHttpError(
				response.status,
				`MCP SSE endpoint answered ${type ?? "no content type"}, not an event stream`,
			);
		}
		let named: (endpoint: URL) => void = () => {};
		let failed: (error: Error) => void = () => {};
		const endpoint = new Promise<URL>((resolve, reject) => {
			named = resolve;
			failed = reject;
		});
		const timer = setTimeout(
			() => failed(new Error("The MCP server did not name its message endpoint")),
			this.options.endpointTimeoutMs ?? DEFAULT_ENDPOINT_TIMEOUT_MS,
		);
		void consumeSseStream(response.body, {
			maxEventBytes: this.options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES,
			onEvent: (event) => {
				if (event.event === "endpoint") {
					try {
						const target = new URL(event.data.trim(), this.url);
						// The token goes with every message: only to the server's own origin.
						if (target.origin !== this.url.origin)
							throw new Error("The MCP server named a message endpoint on another origin");
						named(target);
					} catch (error) {
						failed(error instanceof Error ? error : new Error(String(error)));
					}
					return;
				}
				if ((event.event !== undefined && event.event !== "message") || !event.data.trim()) return;
				try {
					this.emitMessage(parseJsonRpcMessage(JSON.parse(event.data)));
				} catch (error) {
					this.emitError(error);
				}
			},
		})
			.catch((error: unknown) => {
				if (!this.closed) this.emitError(error);
			})
			.finally(() => {
				failed(new McpConnectionClosedError());
				if (!this.closed) {
					this.closed = true;
					this.emitClose();
				}
			});
		try {
			this.endpoint = await endpoint;
		} catch (error) {
			await this.close();
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}

	async send(message: JsonRpcMessage, { signal }: McpTransportSendOptions = {}): Promise<void> {
		if (!this.started || this.closed || !this.endpoint) throw new McpConnectionClosedError();
		if (signal?.aborted) throw new McpAbortError();
		const headers = await this.headers({ "content-type": "application/json" });
		// The token may have taken a refresh: a caller that aborted meanwhile sends nothing, so no tool runs for it.
		if (signal?.aborted) throw new McpAbortError();
		const response = await this.fetch(this.endpoint, {
			method: "POST",
			headers,
			body: JSON.stringify(message),
			signal: this.controller.signal,
		});
		await check(response);
		// The answer comes on the stream; whatever this response says is not read.
		await response.body?.cancel().catch(() => {});
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.controller.abort();
		this.emitClose();
	}

	private async headers(extra: Record<string, string>): Promise<Headers> {
		const headers = new Headers(this.options.headers);
		for (const [name, value] of Object.entries(extra)) headers.set(name, value);
		const token = await this.options.authProvider?.token();
		if (token) headers.set("Authorization", `Bearer ${token}`);
		return headers;
	}
}

async function check(response: Response): Promise<void> {
	if (response.ok) return;
	const body = `${(await response.text().catch(() => "")).slice(0, MAX_ERROR_BODY_BYTES)} `.slice(0, -1);
	if (response.status === 401) throw new McpAuthRequiredError(response, body);
	throw new McpHttpError(response.status, `MCP SSE request failed with status ${response.status}`, body);
}
