// Local models: OpenAI-compatible servers on the owner's own computer (Ollama, LM Studio, llama.cpp, vLLM), each
// offered as a provider. The cloud cannot reach a home computer, so every request goes through the given fetch (down the
// desktop app's link); the server's key, if it has one, is added there and never comes here. Which models a server
// offers is the owner's choice in Settings, never this code's. Copied from the Worker's bot/local-models.ts; its edge
// changed: the fetch is given, not the user object's.
import { openAICompletionsApi } from "@knightcode/ai/api/openai-completions.lazy";
import { createProvider, type MutableModels, type Provider } from "@knightcode/ai/models";
import type { ProviderStreams } from "@knightcode/ai";
import type { LocalModelServer } from "@knightcode/bots-protocol";

export const localProviderId = (serverId: string) => `local-${serverId}`;

/** One server as a provider whose requests go through `fetch`. */
export function localProvider(
	server: LocalModelServer,
	fetch: typeof globalThis.fetch,
): Provider<"openai-completions"> {
	const base = openAICompletionsApi();
	const api: ProviderStreams = {
		stream: (model, context, options) => base.stream(model, context, { ...options, fetch }),
		streamSimple: (model, context, options) => base.streamSimple(model, context, { ...options, fetch }),
	};
	const id = localProviderId(server.id);
	return createProvider({
		id,
		name: server.name,
		baseUrl: server.url,
		// The real key, when the server wants one, is added where the request leaves for the owner's computer.
		auth: {
			apiKey: { name: server.name, resolve: async () => ({ auth: { apiKey: "local" }, source: "your computer" }) },
		},
		models: server.models.map((model) => ({
			id: model,
			name: `${model} (${server.name})`,
			api: "openai-completions" as const,
			provider: id,
			baseUrl: server.url,
			// A server does not say which models read images: the owner marks them in Settings.
			input: server.vision?.includes(model) ? (["text", "image"] as const) : (["text"] as const),
			reasoning: false,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: server.contextWindow,
			maxTokens: Math.min(8_192, Math.floor(server.contextWindow / 4)),
		})),
		api,
	});
}

/** Adds the account's local model servers to `models`, each reached through `fetchFor(server)`. */
export function withLocalModels<M extends MutableModels>(
	models: M,
	servers: readonly LocalModelServer[],
	fetchFor: (server: LocalModelServer) => typeof globalThis.fetch,
): M {
	for (const server of servers)
		if (server.models.length > 0) models.setProvider(localProvider(server, fetchFor(server)));
	return models;
}
