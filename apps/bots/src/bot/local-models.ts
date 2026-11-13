// Local models: OpenAI-compatible servers on the owner's own computer (Ollama, LM Studio, llama.cpp, vLLM), each
// offered as a provider. The cloud cannot reach a home computer, so every request goes to the account's user object,
// which sends it down the desktop app's link; the server's key, if it has one, is added there and never comes here.
// Which models a server offers is the owner's choice in Settings, never this code's.
import type { LocalModelServer } from "@knightcode/bots-protocol";
import { openAICompletionsApi } from "@knightcode/ai/api/openai-completions.lazy";
import { createProvider, type MutableModels, type Provider } from "@knightcode/ai/models";
import type { ProviderStreams } from "@knightcode/ai";
import type { Env } from "../env.ts";

export const localProviderId = (serverId: string) => `local-${serverId}`;

/** A fetch that reaches `server` through the owner's desktop app. */
function tunnelFetch(env: Env, accountId: string, server: LocalModelServer): typeof globalThis.fetch {
	return async (input, init) => {
		const request = new Request(input as RequestInfo, init);
		const user = env.USER.get(env.USER.idFromName(accountId));
		const response = await user.localModelFetch(server.id, {
			url: request.url,
			method: request.method,
			headers: Object.fromEntries(request.headers),
			body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.text(),
		});
		if (!response.body) return response;
		// Stopping the run stops the stream, which closes the connection on the owner's computer.
		const reader = response.body.getReader();
		request.signal.addEventListener("abort", () => void reader.cancel().catch(() => undefined), { once: true });
		const body = new ReadableStream<Uint8Array>({
			async pull(controller) {
				const { done, value } = await reader.read();
				if (done) controller.close();
				else controller.enqueue(value);
			},
			cancel: (reason) => reader.cancel(reason),
		});
		return new Response(body, { status: response.status, headers: response.headers });
	};
}

export function localProvider(env: Env, accountId: string, server: LocalModelServer): Provider<"openai-completions"> {
	const base = openAICompletionsApi();
	const fetch = tunnelFetch(env, accountId, server);
	const api: ProviderStreams = {
		stream: (model, context, options) => base.stream(model, context, { ...options, fetch }),
		streamSimple: (model, context, options) => base.streamSimple(model, context, { ...options, fetch }),
	};
	const id = localProviderId(server.id);
	return createProvider({
		id,
		name: server.name,
		baseUrl: server.url,
		// The real key, when the server wants one, is added in the user object.
		auth: { apiKey: { name: server.name, resolve: async () => ({ auth: { apiKey: "local" }, source: "your computer" }) } },
		models: server.models.map((model) => ({
			id: model,
			name: `${model} (${server.name})`,
			api: "openai-completions" as const,
			provider: id,
			baseUrl: server.url,
			input: ["text" as const],
			reasoning: false,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: server.contextWindow,
			maxTokens: Math.min(8_192, Math.floor(server.contextWindow / 4)),
		})),
		api,
	});
}

/** Adds the account's local model servers to `models`. */
export function withLocalModels<M extends MutableModels>(env: Env, accountId: string, servers: readonly LocalModelServer[] | undefined, models: M): M {
	for (const server of servers ?? []) if (server.models.length > 0) models.setProvider(localProvider(env, accountId, server));
	return models;
}
