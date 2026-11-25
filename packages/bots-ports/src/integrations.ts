// The integration provider (spec section 9): the long-tail source of the connector catalog. Its apps become catalog
// entries, a connection is started on the provider's hosted sign-in page (or with the owner's API key) and the
// provider keeps the credential, and a bot's tool calls pass through it with the owner's connected account. Composio
// is the one provider (bots-adapters/src/providers/integration/composio); tests run its emulator.
import type { CatalogEntry } from "@knightcode/bots-protocol";

/** One tool of an app, as the provider describes it. */
export interface IntegrationTool {
	slug: string;
	name: string;
	description: string;
	/** The app the tool belongs to. */
	toolkit: { slug: string };
	/** JSON Schema of the tool's arguments. */
	input_parameters: Record<string, unknown>;
	/** "readOnlyHint" marks a read; anything else counts as a write. */
	tags: string[];
	version: string;
}

/** An event an app can start a routine on. */
export interface IntegrationTriggerType {
	slug: string;
	name: string;
	description: string;
	/** Needs settings of its own, so it is not offered. */
	requiresConfig: boolean;
}

/** An event registered on a connected account. */
export interface IntegrationTriggerInstance {
	id: string;
	slug: string;
	connectedAccountId: string;
	disabled: boolean;
}

/** What the connectors topic asks of the provider. Every call reaches the provider's API; none is cached here. */
export interface IntegrationProvider {
	/** Every app the provider can connect, as catalog entries (with the provider's notice on each). */
	catalog(): Promise<CatalogEntry[]>;
	/** Starts the hosted sign-in for `toolkit` for `userId`; the owner returns to `callbackUrl`. */
	connect(toolkit: string, userId: string, callbackUrl: string): Promise<{ connectionId: string; redirectUrl: string }>;
	/** Connects `toolkit` with the owner's own API key, which the provider keeps; usable at once. */
	connectWithKey(toolkit: string, userId: string, apiKey: string): Promise<{ connectionId: string }>;
	/** The connection's state; "ACTIVE" once its sign-in completed. */
	connectionStatus(connectionId: string): Promise<string>;
	/** Revokes one connection; true when the provider no longer has it. */
	deleteConnection(connectionId: string): Promise<boolean>;
	/** An app's tool definitions. */
	tools(toolkit: string): Promise<IntegrationTool[]>;
	/** One tool's current definition. */
	tool(slug: string): Promise<IntegrationTool>;
	/** Runs a tool with the owner's connected account. Throws when the provider reports a failure. */
	execute(
		tool: string,
		input: { connectionId: string; userId: string; args: Record<string, unknown>; version?: string },
	): Promise<unknown>;
	/**
	 * Uploads a file for one tool's file parameter (a parameter marked `file_uploadable`); the value the tool takes for
	 * it. Without it, tools with a file parameter cannot be given a file.
	 */
	upload?(input: {
		toolkit: string;
		tool: string;
		name: string;
		mimeType: string;
		bytes: Uint8Array;
	}): Promise<Record<string, unknown>>;
	/** The events an app offers. */
	triggerTypes(toolkit: string): Promise<IntegrationTriggerType[]>;
	/** The events registered for `userId`. */
	triggerInstances(userId: string): Promise<IntegrationTriggerInstance[]>;
	/** Registers an event on a connected account; the instance's id. */
	upsertTrigger(slug: string, input: { connectedAccountId: string; userId: string }): Promise<string>;
	/** Removes a registered event; true when the provider no longer has it. */
	deleteTrigger(id: string): Promise<boolean>;
}
