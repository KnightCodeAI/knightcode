// What automatic preparation reads (The reference project's ObservationProvider port and observation-sources.ts): each provider offers
// sources, each source returns only the owner's records, each with an id, a version and data, and only reads. Records
// are outside data: secret fields are dropped, known secrets redacted and every payload bounded before any model sees
// them. A source with `tools` is an app read through its own read-only tools rather than by record ids.
import { redactSecrets } from "../memory/redact.ts";

/** One source a provider offers. */
export interface ObservationSource {
	id: string;
	label: string;
	description: string;
	/** Changes when the source's connection changes (a reconnect): evidence from another revision no longer counts. */
	revision: string;
	readable: boolean;
	/** How often its change token is checked; 30 minutes by default. */
	pollIntervalMs?: number;
	/** Changes whenever the source's records may have: an unchanged token costs no model call. */
	changeToken?: string;
	/** Read through the app's own read-only tools: a query finds them, a tool call reads. */
	tools?: boolean;
}

/** One read of a source: recent records (a page), exact ids, a tool search or a tool call. */
export interface ObservationQuery {
	revision?: string;
	ids?: string[];
	since?: string;
	cursor?: string;
	asOf?: string;
	query?: string;
	tool?: string;
	args?: Record<string, unknown>;
}

/** One record as the source has it now. */
export interface ObservationRecord {
	id: string;
	version: string;
	available: boolean;
	error?: "unavailable";
	url?: string;
	data: Record<string, unknown>;
}

/** A page of records, with the cursor of the next page when there is one. */
export interface ObservationBatch {
	records: ObservationRecord[];
	nextCursor?: string;
}

/** A source of records. */
export interface ObservationProvider {
	/** A short id without ":"; a source's full id is `<provider>:<source>`. */
	id: string;
	sources(options: { tokens: boolean }): Promise<ObservationSource[]>;
	read(sourceId: string, query: ObservationQuery, signal: AbortSignal): Promise<ObservationBatch>;
}

/** A saved page cursor the source no longer accepts: the scan starts again. */
export class ObservationCursorExpired extends Error {}

/** A read that failed with the service's own status (a rate limit, an outage): its state stays unknown. */
export class SourceReadFailed extends Error {
	readonly status: number;
	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

/** The sources and reads of every provider, sanitised. */
export interface Observations {
	sources(options?: { tokens: boolean }): Promise<ObservationSource[]>;
	read(
		input: ObservationQuery & { sourceId: string },
		signal: AbortSignal,
	): Promise<ObservationBatch & { checkedAt: string }>;
}

const MAX_RECORDS = 20;
const SECRET_KEY =
	/^(?:password|passcode|pin|secret|client_secret|token|access_token|refresh_token|id_token|api_?key|authorization|cookie|set-cookie|private_key|otp|cvv|cvc)$/i;

/** One catalog and one read path over `providers`. */
export function observations(providers: readonly ObservationProvider[]): Observations {
	const byId = new Map(providers.map((provider) => [provider.id, provider]));
	async function sources(options = { tokens: false }): Promise<ObservationSource[]> {
		const groups = await Promise.all(
			providers.map(async (provider) =>
				(await provider.sources(options)).map((source) => {
					if (
						source.pollIntervalMs !== undefined &&
						!(source.pollIntervalMs > 0 && Number.isFinite(source.pollIntervalMs))
					)
						throw new Error("A source returned an invalid check interval.");
					return {
						...source,
						id: `${provider.id}:${identifier(source.id)}`,
						label: redactSecrets(source.label),
						description: redactSecrets(source.description),
						revision: identifier(source.revision),
						readable: source.readable === true,
						...(source.changeToken !== undefined ? { changeToken: identifier(source.changeToken) } : {}),
					};
				}),
			),
		);
		const all = groups.flat();
		if (new Set(all.map((source) => source.id)).size !== all.length) throw new Error("Source ids must be unique.");
		return all;
	}
	async function read(input: ObservationQuery & { sourceId: string }, signal: AbortSignal) {
		signal.throwIfAborted();
		const source = (await sources()).find((candidate) => candidate.id === input.sourceId && candidate.readable);
		if (!source) throw new Error("This source is unavailable.");
		if (input.revision !== undefined && input.revision !== source.revision)
			throw new Error("The source changed before its read.");
		const separator = input.sourceId.indexOf(":");
		const provider = byId.get(input.sourceId.slice(0, separator));
		if (!provider) throw new Error("This source provider is unavailable.");
		const { sourceId: _, ...query } = input;
		const batch = await provider.read(
			input.sourceId.slice(separator + 1),
			{ ...query, revision: source.revision },
			signal,
		);
		signal.throwIfAborted();
		const result = sanitize(batch);
		// The connection may have changed while the provider answered: what it read then is not this revision's.
		if (
			!(await sources()).some(
				(current) => current.id === source.id && current.readable && current.revision === source.revision,
			)
		)
			throw new Error("The source changed during its read.");
		return { ...result, checkedAt: new Date().toISOString() };
	}
	return { sources, read };
}

/** Trust boundary (provider output): bounded records, no secret fields, known secrets redacted, safe identifiers. */
export function sanitize(batch: ObservationBatch): ObservationBatch {
	if (!Array.isArray(batch.records) || batch.records.length > MAX_RECORDS)
		throw new Error("The source returned an invalid observation batch.");
	const budget = Math.floor(100_000 / Math.max(1, batch.records.length));
	return {
		...(batch.nextCursor ? { nextCursor: identifier(batch.nextCursor) } : {}),
		records: batch.records.map(({ id, version, available, error, url, data }) => ({
			id: identifier(id),
			version: identifier(version),
			available: available === true,
			...(error ? { error } : {}),
			...(url && /^https:\/\//.test(url) && redactSecrets(url) === url && url.length <= 2048 ? { url } : {}),
			data: bounded(clean(data) as Record<string, unknown>, budget),
		})),
	};
}

/** An identifier a source returned, refused when it carries a secret. */
function identifier(value: string): string {
	if (typeof value !== "string" || !value || redactSecrets(value) !== value)
		throw new Error("A source returned a private identifier.");
	return value;
}

/** The value without secret fields, its strings redacted and cut at 64,000 characters. */
function clean(value: unknown, depth = 0): unknown {
	if (typeof value === "string") return redactSecrets(value.slice(0, 64_000));
	if (value === null || typeof value !== "object" || depth > 12) return typeof value === "object" ? null : value;
	if (Array.isArray(value)) return value.map((item) => clean(item, depth + 1));
	return Object.fromEntries(
		Object.entries(value as Record<string, unknown>)
			.filter(([key]) => !SECRET_KEY.test(key))
			.map(([key, item]) => [key, clean(item, depth + 1)]),
	);
}

/** A record's data within `budget` characters of JSON: what does not fit is marked truncated. */
function bounded(data: Record<string, unknown>, budget: number): Record<string, unknown> {
	const json = JSON.stringify(data);
	if (json.length <= budget) return data;
	return { truncated: true, preview: json.slice(0, Math.max(0, budget - 100)) };
}
