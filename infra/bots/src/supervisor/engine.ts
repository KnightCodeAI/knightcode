// The few Docker Engine API calls the computer supervisor makes, as JSON over the daemon's socket (`unix://...`), or over
// `http://...` (a test's fake engine). No client library: the supervisor needs six endpoints.
import http from "node:http";

/** An Engine API answer: its status and its parsed JSON body (undefined when it had none). */
export interface EngineAnswer {
	status: number;
	body: unknown;
}

/** Calls the Docker Engine API. */
export interface Engine {
	call(method: string, path: string, body?: unknown): Promise<EngineAnswer>;
}

/** The oldest Engine API version with everything used here (Docker 24). */
const API_VERSION = "v1.43";

/** The engine at `host`: `unix:///var/run/docker.sock`, or an `http://` URL. */
export function dockerEngine(host: string): Engine {
	const target = host.startsWith("unix://")
		? { socketPath: host.slice("unix://".length) }
		: { host: new URL(host).hostname, port: new URL(host).port };
	return {
		call: (method, path, body) =>
			new Promise((resolve, reject) => {
				const payload = body === undefined ? undefined : JSON.stringify(body);
				const request = http.request(
					{
						...target,
						method,
						path: `/${API_VERSION}${path}`,
						headers: payload
							? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) }
							: {},
					},
					(response) => {
						const chunks: Buffer[] = [];
						response.on("data", (chunk: Buffer) => chunks.push(chunk));
						response.on("end", () => {
							const text = Buffer.concat(chunks).toString("utf8");
							resolve({ status: response.statusCode ?? 0, body: parsed(text) });
						});
						response.on("error", reject);
					},
				);
				request.on("error", reject);
				request.end(payload);
			}),
	};
}

/** The engine answers JSON, but a proxy in front of it may not. */
function parsed(text: string): unknown {
	if (!text) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return { message: text };
	}
}

/** Throws the engine's own message unless the status is one of `ok`. */
export function expectStatus(answer: EngineAnswer, what: string, ...ok: number[]): void {
	if (ok.includes(answer.status)) return;
	const message = (answer.body as { message?: string } | undefined)?.message ?? "";
	throw new Error(`${what} failed (${answer.status})${message ? `: ${message}` : ""}`);
}
