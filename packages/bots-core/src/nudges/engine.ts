// Automatic preparation for one bot: source reads with saved scan
// progress and evidence versions, prepared work saved per matter, the code-only change check and the batch check that
// skip a model call when nothing changed, and the server's delivery rules (one matter nudges once, again only on a
// material change; snooze, quiet hours and pause hold it). A check is one observer run: its reads count
// against its own limit, and only evidence it read itself may support what it saves. The model judges usefulness; this
// file decides permission, freshness and delivery.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PreparedWork, SourceCoverage } from "@knightcode/bots-protocol";
import type { Database, Sql } from "@knightcode/bots-ports";
import { latestOwnerWords } from "../bots/bots.ts";
import { redactSecrets } from "../memory/redact.ts";
import { asOutsideText } from "../routines/triggers.ts";
import {
	type Evidence,
	parseSnapshot,
	parseSourceRead,
	parseUpdate,
	type Proposal,
	type Snapshot,
	type SourceRead,
	sourceVersions,
	type Update,
} from "./schema.ts";
import {
	deliveryTime,
	fingerprint,
	isQuietTime,
	ownerTimes,
	type PreparationState,
	preparationState,
} from "./settings.ts";
import {
	ObservationCursorExpired,
	type ObservationQuery,
	type ObservationSource,
	type Observations,
	SourceReadFailed,
} from "./sources.ts";

/** What the engine runs on for one bot. */
export interface EngineDeps {
	database: Database;
	accountId: string;
	botId: string;
	observations: Observations;
	/**
	 * In the save's transaction: shows the nudge (a card in the bot's chat and an inbox item) or updates the one shown
	 * before. Returns the card's entry id. The matter and its nudge commit together.
	 */
	deliver(sql: Sql, work: PreparedWork, entryId: string | undefined): Promise<string>;
	/** In a control's transaction: the nudge card of a matter the owner closed shows its new state. */
	settleCard?(sql: Sql, entryId: string, state: "resolved" | "dismissed"): Promise<void>;
	/** After a commit that changed what the owner sees; `delivered` is the matter that just nudged, if one did. */
	changed(delivered?: PreparedWork): Promise<void>;
	/** In due()'s transaction: queues an observer check with its prompt. */
	queueCheck(sql: Sql, checkId: string, prompt: string): Promise<void>;
	/** The batch check: whether the observer must look. Undefined when there is no model for it. */
	attention?(input: object, signal: AbortSignal): Promise<boolean>;
	/** In due()'s transaction: whether work nobody is waiting on is held now (a usage cap is reached); no check starts. */
	held?(sql: Sql): Promise<boolean>;
}

/** What one source read returns to the observer. */
export interface Observation extends Snapshot {
	events: string[];
	ownerDismissedMatters: { matterKey: string; primary: { sourceId: string; id: string }; sources: Evidence[] }[];
	remainingReads: number;
	ownerTimeZone: string;
	ownerTimes: ReturnType<typeof ownerTimes>;
	records: (Snapshot["records"][number] & { sourceId: string; label: string; checkedAt: string })[];
}

/** A read the batch check made before the observer: handed to it so it does not read again. */
export interface SourceReadResult {
	read: { sourceId: string };
	result: Omit<Observation, "remainingReads">;
}

type Row = {
	id: string;
	proposal: Proposal & { primary: { sourceId: string; id: string } };
	sources: (Evidence & { label: string; revision: string; url?: string; checkedAt: string })[];
	state: PreparedWork["state"];
	next_check: Date | null;
	snoozed_until: Date | null;
	notified_at: Date | null;
	feedback: PreparedWork["feedback"];
	updated_at: Date;
	notified_versions: string | null;
	pending_delivery: string | null;
	notified_deadline: Date | null;
	identity: string;
	entry_id: string | null;
};

const READ_LIMIT = 12;
const SOURCE_TIMEOUT = 45_000;
const MINUTE = 60_000;
const CHECK_INTERVAL = 30 * MINUTE;
const PAGE_INTERVAL = 5 * MINUTE;
const FRESHNESS = 2 * MINUTE;
const MINIMUM_CHECK = 15 * MINUTE;
const BATCH_LEAD = 15 * MINUTE;
const DEADLINE_LEAD = 120 * MINUTE;
const HORIZON_DAYS = 30;
const HEARTBEAT = 5 * MINUTE;
const EVENT_LIMIT = 10;
const EVENT_LENGTH = 4000;
const SCREEN_BYTES = 96_000;
/** A check still running after this long ended without saying so (its process died): it counts as failed. */
const STALE_CHECK = "2 hours";
const interval = (ms: number) => `interval '${ms / 1000} seconds'`;
const backoff = (attempts: string, cap = 86_400) =>
	`clock_timestamp()+LEAST(${cap},1800*power(2,LEAST(${attempts},6)))*interval '1 second'`;
const SOURCE_CHECKPOINT = `jsonb_build_object(
  'cursor',cursor,'scan_since',scan_since,'scan_started',scan_started,'complete_at',complete_at,
  'change_token',change_token,'inspected_signal',inspected_signal,'scan_policy',scan_policy,'scan_token',scan_token,'scan_signal',scan_signal)`;
const RESTORED_SCAN = `cursor=s.scan_checkpoint->>'cursor',scan_since=(s.scan_checkpoint->>'scan_since')::timestamptz,
  scan_started=(s.scan_checkpoint->>'scan_started')::timestamptz,complete_at=(s.scan_checkpoint->>'complete_at')::timestamptz,
  change_token=s.scan_checkpoint->>'change_token',inspected_signal=COALESCE((s.scan_checkpoint->>'inspected_signal')::bigint,0),
  scan_policy=s.scan_checkpoint->>'scan_policy',scan_token=s.scan_checkpoint->>'scan_token',scan_signal=(s.scan_checkpoint->>'scan_signal')::bigint,scan_check=NULL,scan_checkpoint=NULL`;

/** A matter key as stored: the model's key hashed, unless it is already one of ours. */
const matterKey = (value: string) => (/^[a-f0-9]{64}$/.test(value) ? value : fingerprint(value.trim().toLowerCase()));
/** Prepared text as stored: secrets redacted, links replaced. */
const clean = (value: string) =>
	redactSecrets(value).replace(/(?:https?:\/\/|www\.|mailto:)[^\s<>]+/gi, "[source link]");

// Per check, in the process running it: reads made, and sources that failed.
const issuedReads = new Map<string, number>();
const failedSources = new Map<string, Map<string, string>>();

/** Forgets a finished check's read count and failures. */
export function releaseCheck(checkId: string): void {
	issuedReads.delete(checkId);
	failedSources.delete(checkId);
}

/** The engine for one bot. */
export function nudgeEngine(deps: EngineDeps) {
	const { database, accountId, botId } = deps;
	const inAccount = <T>(work: (sql: Sql) => Promise<T>) =>
		database.account(accountId, async (sql) => {
			await lock(sql);
			return work(sql);
		});
	/** A write a check makes: refused once the check is no longer running (it failed, or a newer one replaced it). */
	const inCheck = <T>(checkId: string, work: (sql: Sql) => Promise<T>) =>
		inAccount(async (sql) => {
			const { rows } = await sql.query<{ status: string }>(
				"SELECT status FROM nudge_checks WHERE id = $1 AND bot_id = $2",
				[checkId, botId],
			);
			if (rows[0]?.status !== "running") throw new Error("This check is no longer running.");
			return work(sql);
		});
	async function lock(sql: Sql) {
		await sql.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`nudges:${botId}`]);
	}
	const state = () => database.account(accountId, (sql) => preparationState(sql, accountId));

	async function catalog(signal = AbortSignal.timeout(SOURCE_TIMEOUT), tokens = false): Promise<ObservationSource[]> {
		signal.throwIfAborted();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				deps.observations.sources({ tokens }),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new Error("The source catalog timed out. Its state is unknown.")),
						SOURCE_TIMEOUT,
					);
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	const toWork = (row: Row): PreparedWork => ({
		id: row.id,
		botId,
		matterKey: row.proposal.matterKey,
		category: row.proposal.category,
		title: row.proposal.title,
		summary: row.proposal.summary,
		benefit: row.proposal.benefit,
		delayCost: row.proposal.delayCost,
		draft: row.proposal.draft,
		unknowns: row.proposal.unknowns,
		sources: row.sources.map(({ revision: _, ...source }) => source),
		state: row.state,
		impact: row.proposal.impact,
		deadline: row.proposal.deadline,
		nextCheck: row.next_check?.toISOString() ?? null,
		snoozedUntil: row.snoozed_until?.toISOString() ?? null,
		notifiedAt: row.notified_at?.toISOString() ?? null,
		feedback: row.feedback,
		updatedAt: row.updated_at.toISOString(),
	});

	/** Prepared work whose sources are all still connected at the revision it was read from. */
	async function list(filter?: { id?: string; query?: string }, signal?: AbortSignal): Promise<PreparedWork[]> {
		const sources = await catalog(signal);
		return database.account(accountId, async (sql) =>
			(
				await sql.query<Row>(
					`SELECT * FROM nudge_matters WHERE bot_id=$1 AND ($2::text IS NULL OR id=$2) AND ($3::text IS NULL OR strpos(lower(proposal->>'title'),lower($3))>0)
					AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(sources) s WHERE NOT EXISTS(
					  SELECT 1 FROM jsonb_array_elements($5::jsonb) a WHERE a->>'id'=s->>'sourceId' AND a->>'revision'=s->>'revision'))
					ORDER BY (state IN ('open','offered')) DESC,updated_at DESC LIMIT $4`,
					[
						botId,
						filter?.id ?? null,
						filter?.query ?? null,
						filter ? 3 : 100,
						JSON.stringify(sources.map(({ id, revision }) => ({ id, revision }))),
					],
				)
			).rows.map(toWork),
		);
	}

	/** The open matters (and rated ones) without their drafts: what the observer and the chat see first. */
	async function index(signal?: AbortSignal) {
		return (await list(undefined, signal))
			.filter((work) => work.state === "open" || work.state === "offered" || work.feedback)
			.slice(0, 30)
			.map(({ draft: _draft, benefit: _benefit, delayCost: _delay, unknowns: _unknowns, ...work }) => work);
	}

	/** One matter by id, matters by title, or the index. */
	async function prepared(input: { id?: string; query?: string }, signal?: AbortSignal) {
		if (!input.id && !input.query) return index(signal);
		return list(input, signal);
	}

	/** A read of one source for a check: saved scan progress, evidence versions and coverage follow it. */
	async function read(
		checkId: string,
		raw: unknown,
		signal: AbortSignal,
		options: { expectedPolicy?: string; saving?: boolean; assessmentPolicy?: string } = {},
	): Promise<Observation> {
		const parsed = parseSourceRead(raw);
		const prefs = await state();
		if (options.expectedPolicy && prefs.policy !== options.expectedPolicy)
			throw new Error("The monitoring rules changed. Start a new assessment.");
		if (prefs.paused) throw new Error("Preparation is paused.");
		const descriptor = (await catalog(signal)).find((item) => item.id === parsed.sourceId && item.readable);
		const sourceKey = JSON.stringify([parsed.sourceId, descriptor?.revision]);
		const previousFailure = failedSources.get(checkId)?.get(sourceKey);
		if (previousFailure)
			throw new Error(
				`This source failed during this check: ${previousFailure} Its state is unknown. Wait for its next scheduled check instead of reading it again now.`,
			);
		if (!options.saving) {
			const count = (issuedReads.get(checkId) ?? 0) + 1;
			if (count > READ_LIMIT)
				throw new Error(
					"This source check has reached its read limit. Save prepared work with the source references already read, or finish this check.",
				);
			issuedReads.set(checkId, count);
		}
		if (!descriptor) throw new Error("This source has no read-only reader.");
		const byTools = "query" in parsed || "tool" in parsed;
		if (Boolean(descriptor.tools) !== byTools)
			throw new Error(
				descriptor.tools
					? "Read this source through its own tools: search them with query, then read one with tool and args."
					: "Read this source by record ids, or without them for recent records.",
			);
		const writeSource = <T>(write: (sql: Sql) => Promise<T>) =>
			inCheck(checkId, async (sql) => {
				if (
					!(await catalog(signal)).some(
						(source) => source.id === descriptor.id && source.revision === descriptor.revision && source.readable,
					)
				)
					throw new Error("The source changed before its state could be saved.");
				return write(sql);
			});
		const progress = await database.account(
			accountId,
			async (sql) =>
				(
					await sql.query<{
						revision: string;
						scan_policy: string | null;
						cursor: string | null;
						scan_token: string | null;
						scan_signal: string | null;
						inspected_signal: string;
						signal_version: string;
						scan_started: Date | null;
						scan_since: Date | null;
						complete_at: Date | null;
						claimed_token: string | null;
						events: { signal: number; summary: string }[];
					}>("SELECT * FROM nudge_sources WHERE bot_id=$1 AND source_id=$2", [botId, descriptor.id])
				).rows[0],
		);
		const scope = prefs.policy;
		const scan = progress?.revision === descriptor.revision && progress.scan_policy === scope ? progress : undefined;
		// Change tokens are read only by the heartbeat (they cost a provider call): a check uses the one it claimed.
		const knownToken = descriptor.changeToken ?? progress?.claimed_token ?? null;
		const scanToken = scan?.cursor ? (scan.scan_token ?? null) : knownToken;
		const scanSignal = scan?.cursor
			? Number(scan.scan_signal ?? scan.inspected_signal ?? 0)
			: Number(progress?.signal_version ?? 0);
		let input: ObservationQuery & { sourceId: string } = { ...parsed };
		const ids = "ids" in parsed ? parsed.ids : undefined;
		if (!ids) {
			input = {
				sourceId: parsed.sourceId,
				...("query" in parsed ? { query: parsed.query } : {}),
				...("tool" in parsed ? { tool: parsed.tool, ...(parsed.args ? { args: parsed.args } : {}) } : {}),
				asOf: scan?.scan_started?.toISOString() ?? new Date().toISOString(),
				...(scan?.cursor ? { cursor: scan.cursor } : {}),
				...(scan?.cursor
					? scan.scan_since
						? { since: scan.scan_since.toISOString() }
						: {}
					: scan?.complete_at
						? { since: new Date(scan.complete_at.getTime() - MINUTE).toISOString() }
						: {}),
			};
		}
		const markCoverage = (status: "unavailable" | "blocked") =>
			writeSource((sql) =>
				sql.query(
					`INSERT INTO nudge_sources(account_id,bot_id,source_id,label,status,revision,policy) VALUES($1,$2,$3,$4,$5,$6,$7)
					ON CONFLICT(bot_id,source_id) DO UPDATE SET status=EXCLUDED.status,policy=EXCLUDED.policy,
					failures=CASE WHEN EXCLUDED.status='unavailable' THEN nudge_sources.failures+1 ELSE nudge_sources.failures END,
					next_poll=CASE WHEN EXCLUDED.status='unavailable' THEN ${backoff("nudge_sources.failures")} ELSE nudge_sources.next_poll END`,
					[accountId, botId, descriptor.id, descriptor.label, status, descriptor.revision, scope],
				),
			);
		let result: unknown;
		const readStarted = Date.now();
		try {
			result = await deps.observations.read(input, AbortSignal.any([signal, AbortSignal.timeout(SOURCE_TIMEOUT)]));
			signal.throwIfAborted();
		} catch (error) {
			if ((error as { refused?: boolean } | undefined)?.refused) throw error;
			const status =
				error instanceof SourceReadFailed
					? error.status
					: ((error as { status?: number; statusCode?: number } | undefined)?.status ??
						(error as { statusCode?: number } | undefined)?.statusCode);
			if (status === 429 || (status !== undefined && status >= 500 && status <= 599)) {
				const failed = failedSources.get(checkId) ?? new Map<string, string>();
				failed.set(
					sourceKey,
					redactSecrets(`HTTP ${status}: ${error instanceof Error ? error.message : String(error)}`),
				);
				failedSources.set(checkId, failed);
			}
			if (error instanceof ObservationCursorExpired)
				await writeSource((sql) =>
					sql.query(
						"UPDATE nudge_sources SET cursor=NULL,scan_since=NULL,scan_started=NULL WHERE bot_id=$1 AND source_id=$2 AND revision=$3",
						[botId, descriptor.id, descriptor.revision],
					),
				);
			await markCoverage((error as { blocked?: boolean } | undefined)?.blocked ? "blocked" : "unavailable").catch(
				() => {},
			);
			throw error;
		}
		const snapshot = parseSnapshot(result);
		if (!snapshot) {
			await markCoverage("unavailable");
			throw new Error("The source returned an invalid observation result. Its state is unknown.");
		}
		const checkedAt = new Date(snapshot.checkedAt).getTime();
		const age = Date.now() - checkedAt;
		if (checkedAt < readStarted - 1000 || age > FRESHNESS || age < -5000) {
			await markCoverage("unavailable");
			throw new Error("This saved read is stale. Read the source again.");
		}
		if (JSON.stringify(snapshot).length > 200_000)
			throw new Error("The source result is too large. Read fewer records.");
		const current = (await catalog(signal)).find(
			(item) =>
				item.id === descriptor.id &&
				item.label === descriptor.label &&
				item.revision === descriptor.revision &&
				item.readable,
		);
		if (!current) throw new Error("The source changed during its check.");
		const ownerDismissedMatters = await writeSource(async (sql) => {
			signal.throwIfAborted();
			if ((await preparationState(sql, accountId)).policy !== prefs.policy)
				throw new Error("The monitoring rules changed. Start a new source check.");
			await sql.query(
				`INSERT INTO nudge_sources(account_id,bot_id,source_id,label,checked_at,status,revision) VALUES($1,$2,$3,$4,$5,'ready',$6)
				ON CONFLICT(bot_id,source_id) DO UPDATE SET label=EXCLUDED.label,checked_at=EXCLUDED.checked_at,status='ready',revision=EXCLUDED.revision,
				cursor=CASE WHEN nudge_sources.revision<>EXCLUDED.revision THEN NULL ELSE nudge_sources.cursor END,
				scan_since=CASE WHEN nudge_sources.revision<>EXCLUDED.revision THEN NULL ELSE nudge_sources.scan_since END,
				scan_started=CASE WHEN nudge_sources.revision<>EXCLUDED.revision THEN NULL ELSE nudge_sources.scan_started END,
				complete_at=CASE WHEN nudge_sources.revision<>EXCLUDED.revision THEN NULL ELSE nudge_sources.complete_at END,
				change_token=CASE WHEN nudge_sources.revision<>EXCLUDED.revision THEN NULL ELSE nudge_sources.change_token END,
				scan_policy=CASE WHEN nudge_sources.revision<>EXCLUDED.revision THEN NULL ELSE nudge_sources.scan_policy END,
				scan_check=CASE WHEN nudge_sources.revision<>EXCLUDED.revision THEN NULL ELSE nudge_sources.scan_check END,
				scan_checkpoint=CASE WHEN nudge_sources.revision<>EXCLUDED.revision THEN NULL ELSE nudge_sources.scan_checkpoint END`,
				[accountId, botId, descriptor.id, descriptor.label, snapshot.checkedAt, descriptor.revision],
			);
			if (input.query || input.tool)
				await sql.query(
					`UPDATE nudge_sources SET reads=CASE WHEN reads_check=$3 THEN reads ELSE '[]'::jsonb END || jsonb_build_array($4::jsonb),reads_check=$3
					WHERE bot_id=$1 AND source_id=$2`,
					[
						botId,
						descriptor.id,
						checkId,
						JSON.stringify(input.query ? { query: input.query } : { tool: input.tool, args: input.args ?? {} }),
					],
				);
			if (!ids) {
				await sql.query(
					`UPDATE nudge_sources SET scan_checkpoint=${SOURCE_CHECKPOINT},scan_check=$3
					WHERE bot_id=$1 AND source_id=$2 AND scan_check IS DISTINCT FROM $3`,
					[botId, descriptor.id, checkId],
				);
				await sql.query(
					`UPDATE nudge_sources SET cursor=$3,scan_since=CASE WHEN $3::text IS NOT NULL THEN $4::timestamptz ELSE NULL END,
					scan_started=CASE WHEN $3::text IS NOT NULL THEN $5::timestamptz ELSE NULL END,
					complete_at=CASE WHEN $3::text IS NULL THEN $5::timestamptz ELSE complete_at END,scan_token=$6,scan_signal=$7,
					next_poll=$8,scan_policy=$9,policy=$9 WHERE bot_id=$1 AND source_id=$2`,
					[
						botId,
						descriptor.id,
						snapshot.nextCursor ?? null,
						input.since ?? null,
						input.asOf ?? null,
						scanToken,
						scanSignal,
						new Date(
							Date.now() + (snapshot.nextCursor ? PAGE_INTERVAL : (descriptor.pollIntervalMs ?? CHECK_INTERVAL)),
						).toISOString(),
						scope,
					],
				);
				if (!snapshot.nextCursor)
					await sql.query(
						`UPDATE nudge_sources SET change_token=$3,inspected_signal=GREATEST(inspected_signal,$4),failures=0,
						events=(SELECT COALESCE(jsonb_agg(e),'[]'::jsonb) FROM jsonb_array_elements(events) e WHERE (e->>'signal')::bigint>GREATEST(inspected_signal,$4)),
						next_poll=CASE WHEN signal_version>$4 OR $5::text IS DISTINCT FROM $3::text THEN clock_timestamp() ELSE next_poll END
						WHERE bot_id=$1 AND source_id=$2`,
						[botId, descriptor.id, scanToken, scanSignal, current.changeToken ?? knownToken],
					);
			}
			await sql.query("DELETE FROM nudge_evidence WHERE bot_id=$1 AND source_id=$2 AND source_revision<>$3", [
				botId,
				descriptor.id,
				descriptor.revision,
			]);
			for (const record of snapshot.records)
				await sql.query(
					`INSERT INTO nudge_evidence(account_id,bot_id,source_id,resource_id,version,available,url,check_id,checked_at,source_revision,retry_after,attempts,screen_policy)
					VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,CASE WHEN $6::boolean IS NULL THEN clock_timestamp()+${interval(CHECK_INTERVAL)} END,CASE WHEN $6::boolean IS NULL THEN 1 ELSE 0 END,$11)
					ON CONFLICT(bot_id,source_id,resource_id) DO UPDATE SET version=EXCLUDED.version,available=EXCLUDED.available,url=EXCLUDED.url,
					check_id=EXCLUDED.check_id,checked_at=EXCLUDED.checked_at,source_revision=EXCLUDED.source_revision,
					screen_policy=COALESCE($11::text,CASE WHEN nudge_evidence.check_id=EXCLUDED.check_id AND nudge_evidence.version=EXCLUDED.version AND nudge_evidence.source_revision=EXCLUDED.source_revision THEN nudge_evidence.screen_policy END),
					retry_after=CASE WHEN EXCLUDED.available IS NULL THEN ${backoff("nudge_evidence.attempts")} END,
					attempts=CASE WHEN EXCLUDED.available IS NULL THEN nudge_evidence.attempts+1 ELSE 0 END`,
					[
						accountId,
						botId,
						descriptor.id,
						record.id,
						record.version,
						record.error ? null : record.available,
						record.url ?? null,
						checkId,
						snapshot.checkedAt,
						descriptor.revision,
						options.assessmentPolicy ?? null,
					],
				);
			return (
				await sql.query<{ matter_key: string; primary_record: { sourceId: string; id: string }; sources: Evidence[] }>(
					`SELECT matter_key,primary_record,sources FROM (
					  SELECT proposal->>'matterKey' AS matter_key,proposal->'primary' AS primary_record,sources,updated_at
					  FROM nudge_matters WHERE bot_id=$1 AND state='dismissed'
					  UNION ALL SELECT matter_key,primary_record,sources,updated_at FROM nudge_closures WHERE bot_id=$1 AND state='dismissed'
					) i WHERE primary_record->>'sourceId'=$2 AND primary_record->>'id'=ANY(SELECT jsonb_array_elements_text($4::jsonb))
					  AND sources @> jsonb_build_array(jsonb_build_object('sourceId',$2::text,'revision',$3::text))
					ORDER BY updated_at DESC LIMIT 20`,
					[botId, descriptor.id, descriptor.revision, JSON.stringify(snapshot.records.map(({ id }) => id))],
				)
			).rows.map((row) => ({
				matterKey: row.matter_key,
				primary: { sourceId: row.primary_record.sourceId, id: row.primary_record.id },
				sources: row.sources.map(({ sourceId, id, version }) => ({ sourceId, id, version })),
			}));
		});
		await deps.changed();
		return {
			...snapshot,
			events: ids
				? []
				: (progress?.events ?? [])
						.filter((event) => event.signal > Number(progress?.inspected_signal ?? 0) && event.signal <= scanSignal)
						.map(({ summary }) => summary),
			ownerDismissedMatters,
			remainingReads: Math.max(0, READ_LIMIT - (issuedReads.get(checkId) ?? 0)),
			ownerTimeZone: prefs.timeZone,
			ownerTimes: ownerTimes(snapshot.records, prefs.timeZone),
			records: snapshot.records.map((record) => ({
				...record,
				sourceId: descriptor.id,
				label: descriptor.label,
				checkedAt: snapshot.checkedAt,
			})),
		};
	}

	/** The cited records as this check read them, or why they cannot support what it saves. */
	async function evidence(sql: Sql, references: readonly Evidence[], checkId: string, action: "save" | "resolve") {
		const result: Row["sources"] = [];
		for (const ref of references) {
			const row = (
				await sql.query<{
					source_revision: string;
					revision: string;
					source_status: string;
					check_id: string;
					version: string;
					fresh: boolean;
					available: boolean | null;
					label: string;
					url: string | null;
					checked_at: Date;
				}>(
					`SELECT e.*,s.label,s.revision,s.status AS source_status,e.checked_at>clock_timestamp()-${interval(FRESHNESS)} AS fresh
					FROM nudge_evidence e JOIN nudge_sources s ON s.bot_id=e.bot_id AND s.source_id=e.source_id
					WHERE e.bot_id=$1 AND e.source_id=$2 AND e.resource_id=$3`,
					[botId, ref.sourceId, ref.id],
				)
			).rows[0];
			const reason = !row
				? "the evidence is missing"
				: row.source_revision !== row.revision
					? "the source connection changed"
					: row.source_status !== "ready"
						? "the source is not ready"
						: row.check_id !== checkId
							? "the evidence belongs to an earlier check"
							: row.version !== ref.version
								? "the record version changed"
								: !row.fresh
									? "the read is more than two minutes old"
									: undefined;
			if (reason || !row)
				throw new Error(`Read source ${ref.sourceId} record ${ref.id} again before saving: ${reason}.`);
			if (row.available === null)
				throw new Error(
					`Source ${ref.sourceId} record ${ref.id} could not be checked. It cannot support preparation or resolution.`,
				);
			if (action === "save" && !row.available)
				throw new Error(`Source ${ref.sourceId} record ${ref.id} is no longer available.`);
			result.push({
				...ref,
				label: row.label,
				revision: row.revision,
				...(row.url ? { url: row.url } : {}),
				checkedAt: row.checked_at.toISOString(),
			});
		}
		return result;
	}

	/** proactive_issue: saves, resolves, lists or reads prepared work; a save may nudge the owner. */
	async function save(
		checkId: string,
		raw: unknown,
		expectedPolicy?: string,
		signal = AbortSignal.timeout(SOURCE_TIMEOUT),
	) {
		const input: Update = parseUpdate(raw);
		if (input.action === "list") return index(signal);
		if (input.action === "read") return prepared({ id: input.id }, signal);
		if (
			input.action === "save" &&
			!input.sources.some((ref) => ref.sourceId === input.primary.sourceId && ref.id === input.primary.id)
		)
			throw new Error("The primary record must be one of the cited sources.");
		const prefs = await state();
		if (expectedPolicy && prefs.policy !== expectedPolicy)
			throw new Error("The monitoring rules changed. Start a new assessment.");
		const sources = await catalog(signal);
		if (input.sources.some((ref) => !sources.some((item) => item.readable && item.id === ref.sourceId)))
			throw new Error("A source was disconnected or is unavailable.");
		// Records read by id are read again now; a tool source's evidence is what this check read from it.
		for (const sourceId of new Set(input.sources.map((ref) => ref.sourceId))) {
			if (sources.find((item) => item.id === sourceId)?.tools) continue;
			const references = input.sources.filter((ref) => ref.sourceId === sourceId);
			const current = await read(checkId, { sourceId, ids: [...new Set(references.map((ref) => ref.id))] }, signal, {
				...(expectedPolicy ? { expectedPolicy } : {}),
				saving: true,
			});
			if (
				references.some(
					(ref) => !current.records.some((record) => record.id === ref.id && record.version === ref.version),
				)
			)
				return {
					status: "source_changed",
					observations: current,
					message: "Reassess the latest source before saving this result.",
				};
		}
		signal.throwIfAborted();
		let delivered: PreparedWork | undefined;
		const result = await inCheck(checkId, async (sql) => {
			const current = await preparationState(sql, accountId);
			if (current.policy !== prefs.policy) throw new Error("The monitoring rules changed. Start a new assessment.");
			if (current.paused) throw new Error("Preparation is paused.");
			const active = await catalog(signal);
			const cited = await evidence(sql, input.sources, checkId, input.action);
			if (
				cited.some(
					(source) =>
						!active.some(
							(descriptor) =>
								descriptor.readable && descriptor.id === source.sourceId && descriptor.revision === source.revision,
						),
				)
			)
				throw new Error("A source changed or was disconnected before saving.");
			if (input.action === "resolve") {
				const row = (
					await sql.query<Row>(
						`UPDATE nudge_matters SET state='resolved',next_check=NULL,pending_delivery=NULL,updated_at=now(),
						sources=(SELECT jsonb_agg(COALESCE((SELECT n FROM jsonb_array_elements($4::jsonb) n
						  WHERE n->>'sourceId'=s->>'sourceId' AND n->>'revision'=s->>'revision' AND n->>'id'=s->>'id'),s))
						  FROM jsonb_array_elements(sources) s)
						WHERE id=$1 AND bot_id=$2 AND state IN ('open','offered') AND sources @> $3::jsonb RETURNING *`,
						[
							input.id,
							botId,
							JSON.stringify([{ sourceId: cited[0]!.sourceId, id: cited[0]!.id, revision: cited[0]!.revision }]),
							JSON.stringify(cited),
						],
					)
				).rows[0];
				if (row?.entry_id) await deps.settleCard?.(sql, row.entry_id, "resolved");
				return row ? { status: "resolved", issue: toWork(row) } : { status: "unchanged" };
			}
			const primary = cited.find(
				(source) => source.sourceId === input.primary.sourceId && source.id === input.primary.id,
			)!;
			const key = matterKey(input.matterKey);
			let identity = fingerprint([primary.sourceId, primary.revision, primary.id, key]);
			let previous: Row | undefined = (
				await sql.query<Row>(
					`SELECT * FROM nudge_matters WHERE bot_id=$1
					AND proposal->'primary' @> $2::jsonb AND sources @> $3::jsonb AND proposal->>'matterKey'=$4
					ORDER BY (state IN ('open','offered')) DESC,updated_at DESC LIMIT 1 FOR UPDATE`,
					[
						botId,
						JSON.stringify({ sourceId: primary.sourceId, id: primary.id }),
						JSON.stringify([{ sourceId: primary.sourceId, revision: primary.revision, id: primary.id }]),
						key,
					],
				)
			).rows[0];
			const closed =
				previous ??
				(
					await sql.query<Pick<Row, "state" | "sources" | "identity">>(
						`SELECT state,sources,identity FROM nudge_closures WHERE bot_id=$1
						AND primary_record @> $2::jsonb AND sources @> $3::jsonb AND matter_key=$4 ORDER BY updated_at DESC LIMIT 1`,
						[
							botId,
							JSON.stringify({ sourceId: primary.sourceId, id: primary.id }),
							JSON.stringify([{ sourceId: primary.sourceId, revision: primary.revision, id: primary.id }]),
							key,
						],
					)
				).rows[0];
			if (closed?.state === "resolved" || closed?.state === "dismissed") {
				// A closed matter opens again only for a changed condition (or, once dismissed, a new option) with changed
				// evidence: a moved deadline or a new version alone keeps it closed.
				const changed =
					(input.materialChange === "condition_changed" ||
						(closed.state === "dismissed" && input.materialChange === "new_option")) &&
					closed.sources.some((old) =>
						cited.some(
							(source) => source.sourceId === old.sourceId && source.id === old.id && source.version !== old.version,
						),
					);
				if (!changed) return { status: closed.state, ...(previous ? { issue: toWork(previous) } : {}) };
				identity = fingerprint([identity, closed.identity, sourceVersions(cited)]);
				previous = undefined;
			}
			const now = Date.now();
			const deadline = input.deadline ? new Date(input.deadline).getTime() : null;
			const requested = input.nextCheck ? new Date(input.nextCheck).getTime() : null;
			if (deadline !== null && deadline <= now)
				throw new Error("This deadline has passed. Reassess whether the result is still useful.");
			if (requested !== null && (requested <= now || requested > now + HORIZON_DAYS * 1440 * MINUTE))
				throw new Error(`The next check must be within the next ${HORIZON_DAYS} days.`);
			const nextCheck =
				requested !== null
					? new Date(Math.min(Math.max(requested, now + MINIMUM_CHECK), deadline ?? Number.POSITIVE_INFINITY))
					: deadline !== null && !previous?.notified_at && deadline - DEADLINE_LEAD > now + MINIMUM_CHECK
						? new Date(deadline - DEADLINE_LEAD)
						: null;
			const proposal = {
				...input,
				matterKey: key,
				primary: { sourceId: primary.sourceId, id: primary.id },
				title: clean(input.title),
				summary: clean(input.summary),
				benefit: clean(input.benefit),
				delayCost: clean(input.delayCost),
				draft: clean(input.draft),
				unknowns: input.unknowns.map(clean),
			};
			const id = previous?.id ?? `prep_${randomUUID()}`;
			await sql.query(
				`INSERT INTO nudge_matters(id,account_id,bot_id,identity,proposal,sources,next_check,policy)
				VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(bot_id,identity) DO UPDATE SET proposal=EXCLUDED.proposal,sources=EXCLUDED.sources,
				next_check=CASE WHEN nudge_matters.snoozed_until>now() THEN nudge_matters.snoozed_until ELSE EXCLUDED.next_check END,
				policy=EXCLUDED.policy,updated_at=now()`,
				[
					id,
					accountId,
					botId,
					previous?.identity ?? identity,
					JSON.stringify(proposal),
					JSON.stringify(cited),
					nextCheck?.toISOString() ?? null,
					prefs.policy,
				],
			);
			const versions = fingerprint(sourceVersions(cited));
			const alreadyShown = previous?.notified_at !== null && previous?.notified_at !== undefined;
			const changed =
				previous !== undefined &&
				alreadyShown &&
				previous.notified_versions !== versions &&
				(input.materialChange !== "none" || previous.pending_delivery === versions) &&
				(input.materialChange !== "deadline_advanced" ||
					(deadline !== null &&
						previous.notified_deadline !== null &&
						deadline < previous.notified_deadline.getTime()));
			const snoozed = Boolean(previous?.snoozed_until && previous.snoozed_until.getTime() > now);
			const snoozeEnded = Boolean(previous?.snoozed_until && previous.snoozed_until.getTime() <= now);
			const delivery =
				input.delivery === "offer" &&
				input.evidence === "strong" &&
				input.impact !== "low" &&
				(!alreadyShown || changed || snoozeEnded) &&
				!snoozed
					? deliveryTime(current, now)
					: null;
			// Inside quiet hours only a strong, high-impact matter whose deadline comes before they end goes out now.
			const allowed =
				delivery !== null &&
				(delivery.getTime() <= now || (input.impact === "high" && deadline !== null && deadline < delivery.getTime()));
			if (allowed) {
				const row = (await sql.query<Row>("SELECT * FROM nudge_matters WHERE id=$1 AND bot_id=$2", [id, botId]))
					.rows[0]!;
				const shown = { ...toWork(row), state: "offered" as const, notifiedAt: new Date().toISOString() };
				const entryId = await deps.deliver(sql, shown, row.entry_id ?? undefined);
				await sql.query(
					`UPDATE nudge_matters SET state='offered',entry_id=$3,notified_at=clock_timestamp(),notified_versions=$4,notified_deadline=$5,
					pending_delivery=NULL,snoozed_until=NULL WHERE id=$1 AND bot_id=$2`,
					[id, botId, entryId, versions, input.deadline],
				);
			} else if (delivery)
				await sql.query("UPDATE nudge_matters SET next_check=$3,pending_delivery=$4 WHERE id=$1 AND bot_id=$2", [
					id,
					botId,
					!deadline || delivery.getTime() < deadline ? delivery.toISOString() : null,
					versions,
				]);
			else if (previous?.pending_delivery)
				await sql.query("UPDATE nudge_matters SET pending_delivery=NULL WHERE id=$1 AND bot_id=$2", [id, botId]);
			const row = (await sql.query<Row>("SELECT * FROM nudge_matters WHERE id=$1 AND bot_id=$2", [id, botId])).rows[0]!;
			const issue = toWork(row);
			if (allowed) delivered = issue;
			const unchanged =
				previous !== undefined &&
				isDeepStrictEqual(
					{ ...previous.proposal, sources: sourceVersions(previous.sources) },
					{ ...row.proposal, sources: sourceVersions(row.sources) },
				) &&
				previous.next_check?.getTime() === row.next_check?.getTime();
			return { status: allowed ? "notified" : unchanged ? "unchanged" : "prepared", issue };
		});
		await deps.changed(delivered);
		return result;
	}

	/** Whether the batch check says the observer must look; any doubt says yes. */
	async function needsReview(input: object, signal: AbortSignal): Promise<boolean> {
		if (!deps.attention || Buffer.byteLength(JSON.stringify(input)) > SCREEN_BYTES) return true;
		try {
			return await deps.attention(input, signal);
		} catch {
			signal.throwIfAborted();
			return true;
		}
	}

	/**
	 * Before a check's model runs: reads its claimed sources here, compares the records with the last successful
	 * check's versions, and asks the batch check when everything changed is routine. `true`: nothing to do (finish
	 * quietly). `false`: no batch to read (the observer works from its prompt). Otherwise the reads, for its prompt.
	 */
	async function screen(
		checkId: string,
		signal: AbortSignal,
		owner: object,
	): Promise<true | false | SourceReadResult[]> {
		const prefs = await state();
		const scope = prefs.policy;
		const { sourceIds, issuesDue } = await database.account(accountId, async (sql) => ({
			sourceIds: (
				await sql.query<{ source_id: string }>(
					"SELECT source_id FROM nudge_sources WHERE bot_id=$1 AND claimed_check=$2",
					[botId, checkId],
				)
			).rows.map((row) => row.source_id),
			issuesDue:
				(
					await sql.query(
						"SELECT 1 FROM nudge_matters WHERE bot_id=$1 AND claimed_check=$2 AND state IN ('open','offered') LIMIT 1",
						[botId, checkId],
					)
				).rows.length > 0,
		}));
		if (!sourceIds.length || issuesDue) return false;
		if (isQuietTime(prefs)) {
			// Routine assessments wait for the end of quiet hours: the claim goes back and the sources come due again.
			await inCheck(checkId, (sql) =>
				sql.query(
					`UPDATE nudge_sources SET claimed_check=NULL,claimed_token=NULL,claimed_policy=NULL,claimed_signal=inspected_signal,next_poll=$3
					WHERE bot_id=$1 AND claimed_check=$2`,
					[botId, checkId, deliveryTime(prefs, Date.now())?.toISOString() ?? null],
				),
			);
			return true;
		}
		const sources = await catalog(signal);
		const toolSources = sourceIds.filter((id) =>
			sources.some((source) => source.id === id && source.readable && source.tools),
		);
		const reports: { sourceId: string; count: number; events: string[] }[] = [];
		if (deps.attention && toolSources.length)
			reports.push(
				...(
					await database.account(accountId, (sql) =>
						sql.query<{
							source_id: string;
							inspected_signal: string;
							claimed_signal: string;
							events: { signal: number; summary: string }[];
						}>(
							"SELECT source_id,inspected_signal,claimed_signal,events FROM nudge_sources WHERE bot_id=$1 AND claimed_check=$2 AND source_id=ANY(SELECT jsonb_array_elements_text($3::jsonb))",
							[botId, checkId, JSON.stringify(toolSources)],
						),
					)
				).rows.map((row) => ({
					sourceId: row.source_id,
					count: Number(row.claimed_signal) - Number(row.inspected_signal),
					events: row.events
						.filter(
							(event) => event.signal > Number(row.inspected_signal) && event.signal <= Number(row.claimed_signal),
						)
						.map((event) => event.summary),
				})),
			);
		// A tool source's change notices must carry enough to judge; a short notice or a missing one goes to the observer.
		const completeReports =
			reports.length === toolSources.length &&
			reports.every(
				(report) =>
					report.count > 0 &&
					report.events.length === report.count &&
					report.events.every((event) => event.length < EVENT_LENGTH),
			);
		const before = new Map(
			(
				await database.account(accountId, (sql) =>
					sql.query<{
						source_id: string;
						resource_id: string;
						version: string;
						source_revision: string;
						available: boolean | null;
					}>(
						`SELECT e.source_id,e.resource_id,e.version,e.source_revision,e.available FROM nudge_evidence e
						JOIN nudge_checks c ON c.id=e.check_id AND c.bot_id=e.bot_id
						WHERE e.bot_id=$1 AND e.source_id=ANY(SELECT jsonb_array_elements_text($2::jsonb)) AND e.screen_policy=$3 AND c.status='succeeded'`,
						[botId, JSON.stringify(sourceIds), scope],
					),
				)
			).rows.map(({ source_id, resource_id, ...record }) => [JSON.stringify([source_id, resource_id]), record]),
		);
		const reads: SourceReadResult[] = [];
		let changed = false;
		let bytes = 0;
		const pagesPerSource = Math.max(1, Math.floor(READ_LIMIT / sourceIds.length));
		const differs = (sourceId: string, record: { id: string; version: string; available: boolean }) => {
			const previous = before.get(JSON.stringify([sourceId, record.id]));
			return (
				previous?.version !== record.version ||
				previous.available !== record.available ||
				previous.source_revision !== sources.find((source) => source.id === sourceId)?.revision
			);
		};
		for (const sourceId of sourceIds) {
			const source = sources.find((item) => item.id === sourceId && item.readable);
			if (!source || source.tools) continue;
			for (let page = 0; page < pagesPerSource && bytes < SCREEN_BYTES; page++) {
				if ((issuedReads.get(checkId) ?? 0) >= READ_LIMIT) break;
				try {
					const request = { sourceId };
					const result = await read(checkId, request, signal, { expectedPolicy: scope, assessmentPolicy: scope });
					if (result.records.some((record) => record.error)) {
						// A record that could not be read leaves the scan where it was: a later check reads it again.
						await inCheck(checkId, (sql) =>
							sql.query(
								`UPDATE nudge_sources s SET ${RESTORED_SCAN},next_poll=${backoff("failures")},failures=failures+1
								WHERE s.bot_id=$1 AND s.source_id=$2 AND s.scan_check=$3`,
								[botId, sourceId, checkId],
							),
						);
						break;
					}
					changed ||= result.events.length > 0 || result.records.some((record) => differs(sourceId, record));
					const { remainingReads: _, ...snapshot } = result;
					bytes += Buffer.byteLength(JSON.stringify(snapshot));
					reads.push({ read: request, result: snapshot });
					if (!result.nextCursor) break;
				} catch (error) {
					signal.throwIfAborted();
					console.error(`bot ${botId}: preparation source read`, error);
					break;
				}
			}
		}
		const now = await catalog(signal);
		const valid = reads.filter(({ read: request }) => {
			const source = sources.find((item) => item.id === request.sourceId);
			return now.some((item) => item.id === source?.id && item.revision === source.revision && item.readable);
		});
		if ((!changed || !valid.length) && !toolSources.length) return true;
		if (deps.attention && completeReports && !valid.some(({ result }) => result.nextCursor)) {
			const records = valid.flatMap(({ read: request, result }) =>
				result.records.map((record) => ({
					source_id: request.sourceId,
					id: record.id,
					version: record.version,
					available: record.available,
				})),
			);
			// A change to a record an open matter cites always goes to the observer.
			const affected = await database.account(accountId, (sql) =>
				sql.query(
					`SELECT 1 FROM nudge_matters i CROSS JOIN LATERAL jsonb_array_elements(i.sources) r
					JOIN jsonb_to_recordset($2::jsonb) AS v(source_id text,id text,version text,available boolean)
					ON r->>'sourceId'=v.source_id AND r->>'id'=v.id
					WHERE i.bot_id=$1 AND i.state IN ('open','offered') AND (r->>'version' IS DISTINCT FROM v.version OR NOT v.available) LIMIT 1`,
					[botId, JSON.stringify(records)],
				),
			);
			if (!affected.rows.length) {
				const review = await needsReview(
					{
						owner,
						sources: valid.map(({ read: request, result }) => ({
							read: request,
							result: { ...result, records: result.records.filter((record) => differs(request.sourceId, record)) },
						})),
						reports,
						...(toolSources.length ? { matters: await index(signal) } : {}),
					},
					signal,
				);
				if (!review) {
					if (toolSources.length)
						await inCheck(checkId, async (sql) => {
							if ((await preparationState(sql, accountId)).policy !== scope)
								throw new Error("The monitoring rules changed. Start a new assessment.");
							await sql.query(
								`UPDATE nudge_sources s SET
								scan_checkpoint=CASE WHEN scan_check IS DISTINCT FROM $3 THEN ${SOURCE_CHECKPOINT} ELSE scan_checkpoint END,
								scan_check=$3,inspected_signal=GREATEST(inspected_signal,claimed_signal)
								FROM jsonb_to_recordset($4::jsonb) AS b(id text,revision text)
								WHERE s.bot_id=$1 AND s.source_id=ANY(SELECT jsonb_array_elements_text($2::jsonb)) AND s.claimed_check=$3 AND s.source_id=b.id AND s.revision=b.revision`,
								[
									botId,
									JSON.stringify(toolSources),
									checkId,
									JSON.stringify(
										sources
											.filter((source) => toolSources.includes(source.id))
											.map(({ id, revision }) => ({ id, revision })),
									),
								],
							);
						});
					return true;
				}
			}
		}
		return valid.length ? valid : false;
	}

	/** A source may have changed (an app event): its next check comes due now, with the event's summary. */
	async function signal(sourceId: string, summary?: string): Promise<boolean> {
		const descriptor = (await catalog()).find((source) => source.id === sourceId);
		if (!descriptor) return false;
		await inAccount((sql) =>
			sql.query(
				`INSERT INTO nudge_sources(account_id,bot_id,source_id,label,status,revision,signal_version,next_poll,events)
				VALUES($1,$2,$3,$4,'pending',$5,1,clock_timestamp(),CASE WHEN $6::text IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('signal',1,'summary',$6::text)) END)
				ON CONFLICT(bot_id,source_id) DO UPDATE SET signal_version=nudge_sources.signal_version+1,next_poll=clock_timestamp(),revision=EXCLUDED.revision,
				events=(SELECT COALESCE(jsonb_agg(e ORDER BY i),'[]'::jsonb) FROM (
				  SELECT e,i FROM jsonb_array_elements(
				    CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.events ELSE '[]'::jsonb END ||
				    CASE WHEN $6::text IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object('signal',nudge_sources.signal_version+1,'summary',$6::text)) END
				  ) WITH ORDINALITY AS a(e,i) ORDER BY i DESC LIMIT ${EVENT_LIMIT}) kept),
				cursor=CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.cursor ELSE NULL END,
				complete_at=CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.complete_at ELSE NULL END,
				scan_policy=CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.scan_policy ELSE NULL END,
				scan_check=CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.scan_check ELSE NULL END,
				scan_checkpoint=CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.scan_checkpoint ELSE NULL END,
				status=CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.status ELSE 'pending' END,
				policy=CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.policy ELSE NULL END,
				scan_started=CASE WHEN nudge_sources.revision=EXCLUDED.revision THEN nudge_sources.scan_started ELSE NULL END`,
				[accountId, botId, sourceId, descriptor.label, descriptor.revision, summary?.slice(0, EVENT_LENGTH) ?? null],
			),
		);
		return true;
	}

	/**
	 * The heartbeat: tidies old work, settles checks that ended, and when sources or matters are due and no check runs,
	 * queues one observer check for them. Returns the check queued, if any, and when to look again.
	 */
	async function due(): Promise<{ checkId?: string; next: Date }> {
		const snapshot = await catalog(undefined, true);
		const prefs = await state();
		const quietEnd = isQuietTime(prefs) ? deliveryTime(prefs, Date.now()) : null;
		const result = await inAccount(async (sql) => {
			await sql.query(
				`UPDATE nudge_checks SET status='failed',finished_at=now() WHERE bot_id=$1 AND status='running' AND created_at<now()-interval '${STALE_CHECK}'`,
				[botId],
			);
			// Closed drafts go after 30 days; their closed state stays so dismissed work does not come back.
			await sql.query(
				`INSERT INTO nudge_closures(account_id,bot_id,identity,state,matter_key,primary_record,sources,updated_at)
				SELECT account_id,bot_id,identity,state,proposal->>'matterKey',proposal->'primary',(
				  SELECT jsonb_agg(jsonb_build_object('sourceId',s->>'sourceId','revision',s->>'revision','id',s->>'id','version',s->>'version'))
				  FROM jsonb_array_elements(sources) s
				),updated_at FROM nudge_matters
				WHERE bot_id=$1 AND state IN ('resolved','dismissed') AND updated_at<now()-interval '${HORIZON_DAYS} days'
				ON CONFLICT(bot_id,identity) DO UPDATE SET state=EXCLUDED.state,matter_key=EXCLUDED.matter_key,primary_record=EXCLUDED.primary_record,
				  sources=EXCLUDED.sources,updated_at=EXCLUDED.updated_at
				WHERE nudge_closures.updated_at<EXCLUDED.updated_at`,
				[botId],
			);
			await sql.query(
				`DELETE FROM nudge_matters WHERE bot_id=$1 AND state IN ('resolved','dismissed') AND updated_at<now()-interval '${HORIZON_DAYS} days'`,
				[botId],
			);
			await sql.query(
				`DELETE FROM nudge_evidence WHERE bot_id=$1 AND checked_at<now()-interval '${HORIZON_DAYS} days'`,
				[botId],
			);
			await sql.query(
				`DELETE FROM nudge_checks WHERE bot_id=$1 AND created_at<now()-interval '${HORIZON_DAYS} days' AND status<>'running'`,
				[botId],
			);
			// A failed check's scans go back to where they were, and the matters it claimed come due again.
			await sql.query(
				`UPDATE nudge_sources s SET ${RESTORED_SCAN} FROM nudge_checks c
				WHERE s.bot_id=$1 AND c.bot_id=s.bot_id AND c.id=s.scan_check AND c.status='failed'`,
				[botId],
			);
			await sql.query(
				`UPDATE nudge_matters i SET next_check=clock_timestamp(),claimed_check=NULL FROM nudge_checks c
				WHERE i.bot_id=$1 AND c.bot_id=i.bot_id AND c.id=i.claimed_check AND c.status='failed' AND i.next_check IS NULL`,
				[botId],
			);
			await sql.query(
				`UPDATE nudge_sources s SET scan_check=NULL,scan_checkpoint=NULL FROM nudge_checks c
				WHERE s.bot_id=$1 AND c.bot_id=s.bot_id AND c.id=s.scan_check AND c.status='succeeded'`,
				[botId],
			);
			if (prefs.paused) return undefined;
			if (await deps.held?.(sql)) return undefined;
			const busy =
				(await sql.query("SELECT 1 FROM nudge_checks WHERE bot_id=$1 AND status='running' LIMIT 1", [botId])).rows
					.length > 0;
			if (busy) return undefined;
			if (quietEnd)
				await sql.query(
					`UPDATE nudge_matters SET next_check=$2 WHERE bot_id=$1 AND state IN ('open','offered') AND next_check<=now()
					AND (proposal->>'impact' IS DISTINCT FROM 'high' OR proposal->>'evidence' IS DISTINCT FROM 'strong'
					  OR proposal->>'deadline' IS NULL OR (proposal->>'deadline')::timestamptz>=$2)`,
					[botId, quietEnd.toISOString()],
				);
			const sources = (await catalog())
				.filter((source) =>
					snapshot.some((previous) => previous.id === source.id && previous.revision === source.revision),
				)
				.map((source) => ({ ...source, ...pick(snapshot.find((previous) => previous.id === source.id)) }));
			const issues = (
				await sql.query<Row>(
					"SELECT * FROM nudge_matters WHERE bot_id=$1 AND state IN ('open','offered') AND next_check<=now() ORDER BY next_check LIMIT 10 FOR UPDATE",
					[botId],
				)
			).rows;
			if (quietEnd && !issues.length) return undefined;
			const stored = (
				await sql.query<{
					source_id: string;
					next_poll: Date | null;
					change_token: string | null;
					claimed_token: string | null;
					signal_version: string;
					inspected_signal: string;
					claimed_signal: string;
					scan_policy: string | null;
					claimed_policy: string | null;
					cursor: string | null;
					status: string;
					policy: string | null;
					events: { signal: number; summary: string }[];
				}>("SELECT * FROM nudge_sources WHERE bot_id=$1", [botId])
			).rows;
			const policy = prefs.policy;
			const retryRows = (
				await sql.query<{ source_id: string; resource_id: string }>(
					`SELECT source_id,resource_id FROM nudge_evidence e WHERE bot_id=$1 AND available IS NULL AND retry_after<=clock_timestamp()
					AND EXISTS(SELECT 1 FROM jsonb_array_elements($2::jsonb) a WHERE a->>'id'=e.source_id AND a->>'revision'=e.source_revision)
					ORDER BY retry_after LIMIT 100`,
					[
						botId,
						JSON.stringify(sources.filter((source) => !source.tools).map(({ id, revision }) => ({ id, revision }))),
					],
				)
			).rows;
			const retries = new Map<string, string[]>();
			for (const row of retryRows) {
				const ids = retries.get(row.source_id) ?? [];
				if (ids.length < 10) ids.push(row.resource_id);
				retries.set(row.source_id, ids);
			}
			const dueWithin = (horizon: number) =>
				sources.filter((source) => {
					const previous = stored.find((row) => row.source_id === source.id);
					const pollDue = !previous?.next_poll || previous.next_poll.getTime() <= Date.now() + horizon;
					const changed = source.changeToken !== undefined && source.changeToken !== previous?.change_token;
					const dirty = Number(previous?.signal_version ?? 0) > Number(previous?.inspected_signal ?? 0);
					const unclaimed = Number(previous?.signal_version ?? 0) > Number(previous?.claimed_signal ?? 0);
					const changedWork = changed && (source.changeToken !== previous?.claimed_token || pollDue);
					const changedScope = previous?.scan_policy !== policy && (previous?.claimed_policy !== policy || pollDue);
					return (
						source.readable &&
						Boolean(source.changeToken !== undefined || dirty || previous?.cursor || retries.get(source.id)?.length) &&
						(previous?.status !== "blocked" || previous.policy !== policy) &&
						(Boolean(retries.get(source.id)?.length) ||
							changedScope ||
							(changedWork && (previous?.status !== "unavailable" || pollDue)) ||
							(source.changeToken === undefined && unclaimed) ||
							(pollDue && (dirty || Boolean(previous?.cursor))))
					);
				});
			const pending = (quietEnd ? [] : issues.length || dueWithin(0).length ? dueWithin(BATCH_LEAD) : []).slice(0, 10);
			if (!issues.length && !pending.length) return undefined;
			const checkId = `chk_${randomUUID()}`;
			await sql.query("INSERT INTO nudge_checks(id,account_id,bot_id,status,policy) VALUES($1,$2,$3,'running',$4)", [
				checkId,
				accountId,
				botId,
				policy,
			]);
			for (const source of pending)
				await sql.query(
					`INSERT INTO nudge_sources(account_id,bot_id,source_id,label,status,revision,next_poll,claimed_token,claimed_policy)
					VALUES($1,$2,$3,$4,'pending',$5,$6,$7,$8) ON CONFLICT(bot_id,source_id) DO UPDATE SET next_poll=EXCLUDED.next_poll,
					claimed_token=EXCLUDED.claimed_token,claimed_policy=EXCLUDED.claimed_policy,claimed_signal=nudge_sources.signal_version`,
					[
						accountId,
						botId,
						source.id,
						source.label,
						source.revision,
						new Date(
							Date.now() +
								(source.pollIntervalMs ??
									(stored.find((row) => row.source_id === source.id)?.cursor ? PAGE_INTERVAL : CHECK_INTERVAL)),
						).toISOString(),
						source.changeToken ?? null,
						policy,
					],
				);
			for (const source of pending)
				if (retries.get(source.id)?.length)
					await sql.query(
						`UPDATE nudge_evidence SET retry_after=${backoff("attempts")} WHERE bot_id=$1 AND source_id=$2 AND resource_id=ANY(SELECT jsonb_array_elements_text($3::jsonb)) AND available IS NULL`,
						[botId, source.id, JSON.stringify(retries.get(source.id) ?? [])],
					);
			// Only a pure source batch can be screened without the model: due matters and retries always reach it.
			if (!issues.length && !retries.size)
				await sql.query(
					"UPDATE nudge_sources SET claimed_check=$3 WHERE bot_id=$1 AND source_id=ANY(SELECT jsonb_array_elements_text($2::jsonb))",
					[botId, JSON.stringify(pending.map(({ id }) => id)), checkId],
				);
			await sql.query(
				"UPDATE nudge_matters SET next_check=NULL,claimed_check=$3 WHERE bot_id=$1 AND id=ANY(SELECT jsonb_array_elements_text($2::jsonb))",
				[botId, JSON.stringify(issues.map(({ id }) => id)), checkId],
			);
			const dueSources = pending.map(({ revision: _, changeToken: _token, ...source }) => {
				const row = stored.find((item) => item.source_id === source.id);
				return {
					...source,
					retryIds: retries.get(source.id) ?? [],
					events: (row?.events ?? [])
						.filter((event) => event.signal > Number(row?.inspected_signal ?? 0))
						.map(({ summary }) => summary),
				};
			});
			await deps.queueCheck(
				sql,
				checkId,
				`Assess the due sources and unresolved matters with fresh source reads. Resolve handled matters. Prepare useful private work, and let server policy decide delivery.\n${asOutsideText(
					"the due sources and matters",
					JSON.stringify({
						sources: dueSources,
						issues: issues.map((row) => {
							const { draft: _draft, ...issue } = toWork(row);
							return issue;
						}),
					}),
				)}`,
			);
			return checkId;
		});
		return { ...(result ? { checkId: result } : {}), next: await nextWake() };
	}

	/**
	 * When this bot's preparation looks again: every five minutes. A quiet look costs no model
	 * call; change tokens are rate limited by their sources' own intervals, and a new saved task is seen at the next one.
	 */
	async function nextWake(): Promise<Date> {
		return new Date(Date.now() + HEARTBEAT);
	}

	/** A check ended: its status decides whether its scans and claims stand. */
	async function finishCheck(checkId: string, status: "succeeded" | "failed"): Promise<void> {
		releaseCheck(checkId);
		await inAccount((sql) =>
			sql.query("UPDATE nudge_checks SET status=$3,finished_at=now() WHERE id=$1 AND bot_id=$2 AND status='running'", [
				checkId,
				botId,
				status,
			]),
		);
	}

	/** The check running now, with the rules it started under. */
	async function runningCheck(): Promise<{ id: string; policy: string } | undefined> {
		return database.account(
			accountId,
			async (sql) =>
				(
					await sql.query<{ id: string; policy: string }>(
						"SELECT id,policy FROM nudge_checks WHERE bot_id=$1 AND status='running' ORDER BY created_at DESC LIMIT 1",
						[botId],
					)
				).rows[0],
		);
	}

	/** Coverage of the bot's sources, for its settings and the prepared list. */
	async function view(): Promise<{ items: PreparedWork[]; coverage: SourceCoverage[] }> {
		const [prefs, sources, items] = await Promise.all([state(), catalog(), list()]);
		const coverage = await database.account(accountId, (sql) =>
			sql.query<{
				source_id: string;
				revision: string;
				status: SourceCoverage["status"];
				cursor: string | null;
				unreadable_records: number;
			}>(
				`SELECT s.*,(SELECT count(*)::int FROM nudge_evidence e WHERE e.bot_id=s.bot_id AND e.source_id=s.source_id
				  AND e.source_revision=s.revision AND e.available IS NULL) AS unreadable_records FROM nudge_sources s WHERE bot_id=$1`,
				[botId],
			),
		);
		return {
			items,
			coverage: sources.map((descriptor) => {
				const saved = coverage.rows.find((row) => row.source_id === descriptor.id);
				return {
					sourceId: descriptor.id,
					label: descriptor.label,
					status: prefs.paused
						? "paused"
						: saved?.revision === descriptor.revision &&
							  saved.status === "ready" &&
							  (saved.cursor || saved.unreadable_records)
							? "partial"
							: saved?.revision === descriptor.revision
								? saved.status
								: descriptor.readable
									? "pending"
									: "unavailable",
				};
			}),
		};
	}

	/**
	 * The owner's answer to a matter: dismiss, handled, a snooze, or feedback. From the chat it needs a run the owner
	 * started (`ownerStarted`); a button on the page is the owner's own.
	 */
	async function control(
		id: string,
		input: { action: "dismiss" | "handled" | "useful" | "not_useful" } | { action: "snooze"; minutes: number },
	): Promise<PreparedWork> {
		const saved = await inAccount(async (sql) => {
			const stateAfter = input.action === "dismiss" ? "dismissed" : input.action === "handled" ? "resolved" : null;
			const row = (
				await sql.query<Row>(
					`UPDATE nudge_matters SET state=COALESCE($3,state),feedback=COALESCE($4,feedback),
					snoozed_until=CASE WHEN $5::integer IS NOT NULL THEN now()+$5*interval '1 minute' ELSE snoozed_until END,
					next_check=CASE WHEN $3::text IS NOT NULL THEN NULL WHEN $5::integer IS NOT NULL THEN now()+$5*interval '1 minute' ELSE next_check END,
					pending_delivery=CASE WHEN $3::text IS NOT NULL THEN NULL ELSE pending_delivery END,
					updated_at=now() WHERE id=$1 AND bot_id=$2 RETURNING *`,
					[
						id,
						botId,
						stateAfter,
						input.action === "useful" || input.action === "not_useful" ? input.action : null,
						input.action === "snooze" ? input.minutes : null,
					],
				)
			).rows[0];
			if (!row) throw new Error("This prepared work is unavailable.");
			if (stateAfter && row.entry_id) await deps.settleCard?.(sql, row.entry_id, stateAfter);
			return toWork(row);
		});
		await deps.changed();
		return saved;
	}

	/** Everything prepared from a source the owner removed. */
	async function forgetSource(sourceId: string): Promise<void> {
		await inAccount(async (sql) => {
			for (const table of ["nudge_matters", "nudge_closures"])
				await sql.query(
					`DELETE FROM ${table} WHERE bot_id=$1 AND EXISTS(SELECT 1 FROM jsonb_array_elements(sources) s WHERE s->>'sourceId'=$2)`,
					[botId, sourceId],
				);
			for (const table of ["nudge_evidence", "nudge_sources"])
				await sql.query(`DELETE FROM ${table} WHERE bot_id=$1 AND source_id=$2`, [botId, sourceId]);
		});
		await deps.changed();
	}

	/** What a check's observer is given first: the rules, the time zone, the open matters and the source catalog. */
	async function context(signal?: AbortSignal) {
		const prefs = await state();
		// The owner's own latest words tell the language to write summaries in; a time zone never does.
		const words = await database.account(accountId, (sql) => latestOwnerWords(sql, botId));
		// The first nudge the owner gets says, once, that more will follow and how to stop them.
		const nudgedBefore = await database.account(
			accountId,
			async (sql) =>
				(await sql.query("SELECT 1 FROM nudge_matters WHERE bot_id=$1 AND notified_at IS NOT NULL LIMIT 1", [botId]))
					.rows.length > 0,
		);
		return {
			policy: prefs.policy,
			notificationRule: prefs.rule,
			ownerTimeZone: prefs.timeZone,
			...(words ? { ownerWrites: words.slice(0, 200) } : {}),
			...(nudgedBefore
				? {}
				: {
						firstNudge:
							"The owner has had no nudge yet: the summary of the first one you save ends with one short sentence, before any question, saying you will keep flagging things like this and they can tell you to stop.",
					}),
			issues: await index(signal),
			sources: (await catalog(signal)).map(({ revision: _, changeToken: _token, ...source }) => source),
		};
	}

	return {
		read,
		save,
		screen,
		signal,
		due,
		nextWake,
		finishCheck,
		runningCheck,
		view,
		control,
		prepared,
		forgetSource,
		context,
		state,
	};
}

/** The fields a token catalog adds to the plain one. */
function pick(source: ObservationSource | undefined): Partial<ObservationSource> {
	return source?.changeToken !== undefined ? { changeToken: source.changeToken } : {};
}

/** The engine's type. */
export type NudgeEngine = ReturnType<typeof nudgeEngine>;

/** The preparation state type, for callers. */
export type { PreparationState };
