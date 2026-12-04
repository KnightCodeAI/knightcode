// Vault tools for bots (spec section 21): request_secret asks the owner for a credential in a protected card;
// call_with_secret makes a request to the credential's own origin with the value injected server-side (Bearer, a named
// header, or Basic), and scrubs the value from the response in plain and common encoded forms; forget_secret removes one.
// The model never sees a value.
import type { VaultItem } from "@knightcode/bots-protocol";
import { defineTool } from "@knightcode/durable";
import { obj, opt, str, union, lit } from "@knightcode/schema";
import { END_TURN } from "../actions/action-tools.ts";
import { type FetchPolicy, guardedFetch } from "../connectors/guarded-fetch.ts";
import { ASKED_OWNER } from "../threads/model-reply.ts";

const RESPONSE_MAX = 20_000;
export const SCRUBBED = "[secret removed]";

const utf8 = (text: string) => new TextEncoder().encode(text);
const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const base64url = (bytes: Uint8Array) => base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

/** Every form a value may come back in: plain, base64 (standard and URL-safe, with and without padding), percent-encoded, hex. */
export function encodings(value: string): string[] {
	const bytes = utf8(value);
	const forms = new Set([
		value,
		base64(bytes),
		base64(bytes).replace(/=+$/, ""),
		base64url(bytes),
		encodeURIComponent(value),
		hex(bytes),
		JSON.stringify(value).slice(1, -1),
	]);
	return [...forms].filter((form) => form.length >= 4).sort((a, b) => b.length - a.length);
}

/** `text` with every encoding of every secret replaced. */
export function scrub(text: string, secrets: string[]): string {
	let out = text;
	for (const secret of secrets) for (const form of encodings(secret)) out = out.split(form).join(SCRUBBED);
	return out;
}

export interface VaultAccess {
	/** A credentialed write, through the owner's approval; its outcome, or why it waits (`asked`: a card is up). */
	write?(request: {
		name: string;
		method: string;
		url: string;
		body?: string;
	}): Promise<{ ok: boolean; text: string; asked?: boolean }>;
	list(): Promise<VaultItem[]>;
	/** The value, server-side only. */
	reveal(id: string): Promise<string>;
	forget(id: string): Promise<void>;
	/** Saves a new item (a login the bot made for a new account). The value never reaches the model. */
	put?(input: { kind: "login"; name: string; origin: string; value: string }): Promise<VaultItem>;
	/** Shows the owner a protected card to enter a credential. */
	request(input: { name: string; origin: string; kind: VaultItem["kind"] | "code" }): Promise<void>;
	/** Development only: local origins reachable over plain HTTP (the browser tests' fake services). */
	localOrigins?: string[];
	/** The network credentialed calls go over (on Node, the public-only transport); the global fetch when unset. */
	transport?: FetchPolicy["fetch"];
}

/** Development servers only (BOTS_DEV_SEED): the local origins credentialed calls may reach. */
export const devVaultOrigins = (env: { BOTS_DEV_SEED?: string; BOTS_DEV_VAULT_ORIGINS?: string }) =>
	env.BOTS_DEV_SEED === "1" ? (env.BOTS_DEV_VAULT_ORIGINS ?? "").split(",").filter(Boolean) : [];

/** The request headers carrying `value` for `item`, and every string that must be scrubbed. */
export function injection(item: VaultItem, value: string): { headers: Record<string, string>; secrets: string[] } {
	if (item.injection === "header" && item.header) return { headers: { [item.header]: value }, secrets: [value] };
	if (item.injection === "basic") {
		// A Basic credential is stored as "user:password"; its base64 form is what goes on the wire.
		return {
			headers: { authorization: `Basic ${base64(utf8(value))}` },
			secrets: [value, ...value.split(":").filter((part) => part.length >= 4)],
		};
	}
	return { headers: { authorization: `Bearer ${value}` }, secrets: [value] };
}

/** 24 characters from letters, digits and symbols every site accepts, with at least one of each kind. */
export function generatePassword(): string {
	const sets = ["abcdefghijkmnopqrstuvwxyz", "ABCDEFGHJKLMNPQRSTUVWXYZ", "23456789", "!@#$%^&*-_"];
	const all = sets.join("");
	// Rejection sampling, so every character is equally likely.
	const pick = (alphabet: string) => {
		const limit = 256 - (256 % alphabet.length);
		for (;;) {
			const byte = crypto.getRandomValues(new Uint8Array(1))[0]!;
			if (byte < limit) return alphabet[byte % alphabet.length]!;
		}
	};
	const chars = [...sets.map(pick), ...Array.from({ length: 20 }, () => pick(all))];
	for (let i = chars.length - 1; i > 0; i--) {
		const j = crypto.getRandomValues(new Uint8Array(1))[0]! % (i + 1);
		[chars[i], chars[j]] = [chars[j]!, chars[i]!];
	}
	return chars.join("");
}

const text = (value: string, isError = false) => ({
	output: [{ type: "text" as const, text: value }],
	...(isError ? { isError } : {}),
});

/** Sends one credentialed request to the item's own origin and returns its scrubbed text. */
export async function callWithSecret(
	item: VaultItem,
	value: string,
	request: { method: string; url: string; body?: string },
	localOrigins: readonly string[] = [],
	transport?: FetchPolicy["fetch"],
): Promise<{ ok: boolean; text: string }> {
	const { headers, secrets } = injection(item, value);
	try {
		const response = await guardedFetch(
			request.url,
			{
				method: request.method,
				headers: { ...headers, ...(request.body ? { "content-type": "application/json" } : {}) },
				...(request.body ? { body: request.body } : {}),
			},
			{
				allowPrivate: localOrigins.includes(new URL(request.url).origin) ? [new URL(request.url).host] : [],
				sameOrigin: true,
				...(transport ? { fetch: transport } : {}),
			},
		);
		const body = (await response.text()).slice(0, RESPONSE_MAX);
		// Status, content type and body only: response headers carry session cookies and tokens the service just
		// issued for this credential, which the model must not see any more than the credential itself.
		const type = response.headers.get("content-type");
		return {
			ok: response.ok,
			text: scrub(`HTTP ${response.status}${type ? `\ncontent-type: ${type}` : ""}\n\n${body}`, secrets),
		};
	} catch (error) {
		return { ok: false, text: scrub(error instanceof Error ? error.message : String(error), secrets) };
	}
}

export function vaultTools(vault: VaultAccess) {
	return [
		defineTool({
			name: "call_with_secret",
			description: "Call an HTTPS API with a vault credential (by name) added for you; you never see the value.",
			deferred: true,
			parameters: obj({
				name: str(),
				url: str(),
				method: opt(union([lit("GET"), lit("POST"), lit("PUT"), lit("PATCH"), lit("DELETE")])),
				body: opt(str()),
			}),
			execute: async (args) => {
				const item = (await vault.list()).find((candidate) => candidate.name === args.name && candidate.kind === "api");
				if (!item?.origin)
					return text(`No API credential named ${args.name}. Ask the owner with request_secret.`, true);
				let url: URL;
				try {
					url = new URL(args.url);
				} catch {
					return text("That is not a URL.", true);
				}
				// Only to the credential's own origin, over HTTPS.
				const local = vault.localOrigins?.includes(url.origin) === true;
				if ((url.protocol !== "https:" && !local) || url.origin !== new URL(item.origin).origin)
					return text(`${args.name} is for ${item.origin}; it is never sent anywhere else.`, true);
				const method = args.method ?? "GET";
				// A write changes something at the service: it is an action, approved like any other.
				if (method !== "GET") {
					if (!vault.write)
						return text("Writes with a credential need the owner's approval, which is not available here.", true);
					const result = await vault.write({
						name: item.name,
						method,
						url: url.href,
						...(args.body ? { body: args.body } : {}),
					});
					// Waiting on the owner's card: the turn ends there, as at every card.
					return result.asked ? { ...text(result.text), control: END_TURN } : text(result.text, !result.ok);
				}
				const result = await callWithSecret(
					item,
					await vault.reveal(item.id),
					{ method, url: url.href },
					vault.localOrigins,
					vault.transport,
				);
				return text(result.text, !result.ok);
			},
		}),
		defineTool({
			name: "list_secrets",
			description:
				"List the owner's vault items you can use: names, kinds, sites, ids and a login's field names. Never values.",
			deferred: true,
			parameters: obj({}),
			execute: async () => {
				const items = await vault.list();
				if (items.length === 0)
					return text(
						"The vault is empty. Ask the owner with request_secret, or make a login for a new account with create_login.",
					);
				return text(
					items
						.map(
							(item) =>
								`- ${item.name} (${item.kind}${item.origin ? `, ${item.origin}` : ""}) id ${item.id}${item.fields ? `, fields: ${item.fields.join(", ")}` : ""}`,
						)
						.join("\n"),
				);
			},
		}),
		...(vault.put
			? [
					defineTool({
						name: "create_login",
						description:
							"When you sign up for a new account on a site: makes a strong password you never see and saves it in the vault with the username. Fill it with browser_act (vaultItem + field).",
						deferred: true,
						parameters: obj({ name: str(), origin: str({ description: "https://site.example" }), username: str() }),
						execute: async (args) => {
							let origin: string;
							try {
								origin = new URL(args.origin).origin;
							} catch {
								return text("That is not a site address.", true);
							}
							if ((await vault.list()).some((item) => item.name === args.name))
								return text(`The vault already has an item named ${args.name}. Use it, or pick another name.`, true);
							try {
								const item = await vault.put!({
									kind: "login",
									name: args.name,
									origin,
									value: JSON.stringify({ username: args.username, password: generatePassword() }),
								});
								return text(
									`Saved "${item.name}" (id ${item.id}) for ${origin} with fields username and password. Fill both from the vault; you cannot read the password.`,
								);
							} catch (error) {
								return text(error instanceof Error ? error.message : String(error), true);
							}
						},
					}),
				]
			: []),
		defineTool({
			name: "request_secret",
			description:
				"Ask the owner for a credential for an origin in a protected card: an API key, a variable, a login (a sign-in form, where they may also pick a saved login or sign in on your screen themselves), or a one-time code a site sent them (it goes straight into the page with browser_act; you never see it).",
			deferred: true,
			parameters: obj({ name: str(), origin: str(), kind: union([lit("api"), lit("login"), lit("env"), lit("code")]) }),
			execute: async (args) => {
				await vault.request(args);
				// A card waiting for the owner ends the turn; their answer (never the value) comes as the next message.
				return { ...text(`The owner is asked in a protected card. ${ASKED_OWNER}`), control: END_TURN };
			},
		}),
		defineTool({
			name: "forget_secret",
			description: "Remove a vault credential by name.",
			deferred: true,
			parameters: obj({ name: str() }),
			execute: async (args) => {
				const item = (await vault.list()).find((candidate) => candidate.name === args.name);
				if (!item) return text(`No credential named ${args.name}.`, true);
				await vault.forget(item.id);
				return text(`Removed ${args.name}.`);
			},
		}),
	];
}
