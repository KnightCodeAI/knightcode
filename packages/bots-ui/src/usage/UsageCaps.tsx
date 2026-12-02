// Usage caps on the Usage page: the caps on all bots together, each bot's own caps (also in its settings, with the
// same fields, CapFields), what a reached cap stops, then every cap that is set with its use this day or month.
import type { Bot, CapLimits, CapState, UsageCaps as Caps } from "@knightcode/bots-protocol";
import { useEffect, useState } from "react";
import { Input } from "../primitives/Input.tsx";
import { Select } from "../primitives/Select.tsx";
import { BotAvatarView } from "../avatar/BotAvatarView.tsx";
import { BOTS, type BotList, useResource, useStore } from "../state/store.ts";
import { around, capPeriod, paceOf } from "./pace.ts";
import { PaceMark } from "./PaceMark.tsx";

const FIELDS = [
	{ field: "dailyUsd", label: "Per day", unit: "usd" },
	{ field: "monthlyUsd", label: "Per month", unit: "usd" },
	{ field: "dailyTokens", label: "Tokens per day", unit: "tokens" },
	{ field: "monthlyTokens", label: "Tokens per month", unit: "tokens" },
] as const;

type Draft = Record<(typeof FIELDS)[number]["field"], string>;
const draftOf = (limits: CapLimits | undefined): Draft =>
	Object.fromEntries(FIELDS.map(({ field }) => [field, limits?.[field] ? String(limits[field]) : ""])) as Draft;

/** The limits a draft holds, or undefined when one is not a cap: empty is none, dollars 0 or more, tokens whole. */
export function limitsOf(draft: Draft): CapLimits | undefined {
	const limits: CapLimits = {};
	for (const { field, unit } of FIELDS) {
		const raw = draft[field].trim().replace(/[$,\s]/g, "");
		if (raw === "") continue;
		const value = Number(raw);
		if (!Number.isFinite(value) || value < 0 || (unit === "tokens" && !Number.isInteger(value))) return undefined;
		if (value > 0) limits[field] = value;
	}
	return limits;
}

/** Four fields for one set of caps; each saves when it loses focus or on Enter. */
export function CapFields({
	limits,
	onSave,
	label,
}: {
	limits: CapLimits | undefined;
	onSave: (limits: CapLimits) => Promise<unknown>;
	label: string;
}) {
	const [draft, setDraft] = useState(() => draftOf(limits));
	const [problem, setProblem] = useState<string>();
	const saved = JSON.stringify(limits ?? {});
	useEffect(() => setDraft(draftOf(JSON.parse(saved) as CapLimits)), [saved]);
	const save = () => {
		const next = limitsOf(draft);
		if (!next)
			return setProblem("Use a number: dollars like 2.50, tokens as a whole number. Leave a field empty for no cap.");
		setProblem(undefined);
		if (JSON.stringify(next) !== saved) void onSave(next).catch(() => setProblem("That did not save. Try again."));
	};
	return (
		<div className="kb-caps__editor">
			<div className="kb-caps__fields" role="group" aria-label={label}>
				{FIELDS.map(({ field, label: name, unit }) => (
					<label key={field} className="kb-caps__field">
						<span className="kb-caps__field-name">{name}</span>
						<span className="kb-caps__input" data-unit={unit}>
							{unit === "usd" && <span className="kb-caps__prefix">$</span>}
							<Input
								aria-label={`${label}: ${name.toLowerCase()}`}
								inputMode={unit === "usd" ? "decimal" : "numeric"}
								placeholder="No cap"
								value={draft[field]}
								onChange={(event) => {
									setDraft((current) => ({ ...current, [field]: event.target.value }));
									setProblem(undefined);
								}}
								onBlur={save}
								onKeyDown={(event) => {
									if (event.key === "Enter") save();
								}}
							/>
						</span>
					</label>
				))}
			</div>
			{problem && (
				<span className="kb-caps__problem" role="alert">
					{problem}
				</span>
			)}
		</div>
	);
}

const amount = (cap: Pick<CapState, "unit">, value: number) =>
	cap.unit === "usd" ? `$${value.toFixed(2)}` : `${new Intl.NumberFormat().format(Math.round(value))} tokens`;

const resets = (cap: CapState) =>
	`Resets ${new Date(cap.resetsAt).toLocaleString(undefined, {
		weekday: cap.period === "day" ? "short" : undefined,
		month: cap.period === "month" ? "short" : undefined,
		day: cap.period === "month" ? "numeric" : undefined,
		hour: "numeric",
		minute: "2-digit",
	})}`;

/** One cap's use as a line and a bar: quiet, then amber from 80%, red once reached. */
function CapUse({ cap, name }: { cap: CapState; name: string }) {
	const tone = cap.reached ? "reached" : cap.warn ? "close" : undefined;
	const width = Math.min(100, cap.percent);
	const pace = paceOf({ ...capPeriod(cap.period, cap.resetsAt), now: Date.now(), used: cap.used, total: cap.limit });
	return (
		<li className="kb-caps__use" data-tone={tone} data-ref="usage-cap">
			<div className="kb-caps__use-top">
				<span className="kb-caps__who">
					{name} · {cap.period === "day" ? "today" : "this month"}
				</span>
				<span className="kb-caps__amount">
					{amount(cap, cap.used)} of {amount(cap, cap.limit)}
				</span>
			</div>
			<div
				className="kb-usage-meter__track"
				role="meter"
				aria-label={`${name}, ${cap.period === "day" ? "today" : "this month"}: ${cap.percent}% of the cap`}
				aria-valuemin={0}
				aria-valuemax={100}
				aria-valuenow={width}
			>
				<span className="kb-usage-meter__fill kb-caps__fill" style={{ width: `${width}%` }} />
				{!cap.reached && <PaceMark percent={pace.percent} period={cap.period} />}
			</div>
			<span className="kb-caps__caption">
				{cap.reached ? "Reached. " : cap.warn ? `${cap.percent}% used. ` : ""}
				{!cap.reached && pace.runsOutAt ? `Reaches the cap ${around(pace.runsOutAt, cap.period)} at this pace. ` : ""}
				{resets(cap)}
			</span>
		</li>
	);
}

/** The section. */
export function UsageCaps({ bots }: { bots: readonly Bot[] }) {
	const store = useStore();
	const { data: account } = useResource("account", (api) => api.getAccount({}));
	const { data } = useResource("usage-caps", (api) => api.usageCaps({}));
	if (!account) return null;
	const caps: Caps = account.usageCaps ?? {};
	const save = async (next: Caps) => {
		await store.api.updateAccount({ usageCaps: next });
		await Promise.all([store.reload("account"), store.reload("usage-caps")]);
	};
	const saveBot = async (bot: Bot, next: CapLimits) => {
		const saved = await store.api.updateBot({ botId: bot.id, caps: next });
		store.set<BotList>(
			BOTS,
			(list) => list && { ...list, bots: list.bots.map((b) => (b.id === saved.id ? saved : b)) },
		);
		await store.reload("usage-caps");
	};
	const nameOf = (cap: CapState) =>
		cap.scope === "account" ? "All bots" : (bots.find((bot) => bot.id === cap.botId)?.name ?? "A bot");
	const states = data?.caps ?? [];
	return (
		<section className="kb-usage-block kb-caps" data-ref="usage-caps">
			<h3 className="kb-usage-block__title">Usage caps</h3>
			<div className="kb-usage-card kb-usage-card--rows">
				<div className="kb-usage-row kb-caps__row">
					<div className="kb-usage-row__copy">
						<span>All bots together</span>
						<span className="kb-usage-row__hint">
							Model use across all your bots. A bot's own caps are under Each bot.
						</span>
					</div>
					<CapFields label="All bots" limits={caps.account} onSave={(account) => save({ ...caps, account })} />
				</div>
				<div className="kb-usage-row">
					<div className="kb-usage-row__copy">
						<span>When a cap is reached</span>
						<span className="kb-usage-row__hint">Work already running finishes either way.</span>
					</div>
					<Select
						label="When a cap is reached"
						dataRef="caps-stops"
						value={caps.stops ?? "unattended"}
						onValueChange={(stops) => void save({ ...caps, stops: stops as Caps["stops"] })}
						options={[
							{ value: "unattended", label: "Stop work nobody waits on" },
							{ value: "everything", label: "Stop everything" },
						]}
					/>
				</div>
			</div>
			{bots.length > 0 && (
				<>
					<h4 className="kb-usage-block__title kb-caps__sub">Each bot</h4>
					<div className="kb-usage-card kb-usage-card--rows">
						{bots.map((bot) => (
							<div key={bot.id} className="kb-usage-row kb-caps__row" data-ref="bot-caps">
								<div className="kb-usage-row__copy kb-caps__bot">
									<BotAvatarView
										shape={bot.avatar.shape}
										color={bot.avatar.color}
										size={20}
										isInteractive={false}
										isFollowingPointer={false}
									/>
									<span>{bot.name}</span>
								</div>
								<CapFields label={`${bot.name}'s caps`} limits={bot.caps} onSave={(next) => saveBot(bot, next)} />
							</div>
						))}
					</div>
				</>
			)}
			{states.length > 0 && (
				<ul className="kb-caps__uses" aria-label="Caps and their use">
					{states.map((cap) => (
						<CapUse key={cap.id} cap={cap} name={nameOf(cap)} />
					))}
				</ul>
			)}
			<p className="kb-usage-note">
				Work nobody waits on is routines, messages from other bots, automatic preparation and other people in your chat
				apps. Days and months run in UTC. Dollars use the providers' listed prices, and models with no price count only
				in tokens.
			</p>
		</section>
	);
}
