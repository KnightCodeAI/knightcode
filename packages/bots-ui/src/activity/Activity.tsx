// Activity: every run across bots, newest first, filtered by status and date. A running one can be stopped.
import type { RunStatus, SecurityEvent } from "@knightcode/bots-protocol";
import { AppWindow, Code2, Database, KeyRound, LogIn, Plug, ShieldCheck, Terminal } from "../icons/index.ts";
import { type ReactNode, useEffect, useState } from "react";
import { formatStamp } from "../chat/layout.ts";
import { NotLoaded, SettingsCard, SettingsRow } from "../settings/parts.tsx";
import { Chips } from "../connectors/Catalog.tsx";
import { Select } from "../primitives/Select.tsx";
import { RunHistory } from "../routines/RunHistory.tsx";
import { navigate } from "../shell/routes.ts";
import { useBots, useResource, useStore } from "../state/store.ts";

const DAY = 86_400_000;
const RANGES = [
	{ value: "1", label: "Today" },
	{ value: "7", label: "Last 7 days" },
	{ value: "30", label: "Last 30 days" },
	{ value: "all", label: "All time" },
];

/** The Activity panel. */
export function Activity() {
	const store = useStore();
	const [tab, setTab] = useState<"runs" | "security">("runs");
	const [status, setStatus] = useState<RunStatus | "all">("all");
	const [range, setRange] = useState("7");
	const from = range === "all" ? undefined : Date.now() - Number(range) * DAY;
	const key = `runs:all:${status}:${range}`;
	const { data, error } = useResource(key, (api) =>
		api.listRuns({ status: status === "all" ? undefined : status, from }),
	);
	const { data: bots } = useBots();
	const runs = [...(data?.runs ?? [])].sort((a, b) => b.startedAt - a.startedAt);
	const tabs = (
		<div className="kb-vault__tabs" role="tablist" aria-label="Activity">
			{(
				[
					["runs", "Runs"],
					["security", "Security"],
				] as const
			).map(([id, label]) => (
				<button
					key={id}
					type="button"
					role="tab"
					aria-selected={tab === id}
					className="kb-vault__tab"
					onClick={() => setTab(id)}
				>
					<span className="kb-vault__tab-label">{label}</span>
				</button>
			))}
		</div>
	);
	if (tab === "security")
		return (
			<div className="kb-activity">
				{tabs}
				<SecurityLog botName={(id) => bots?.bots.find((b) => b.id === id)?.name} />
			</div>
		);
	return (
		<div className="kb-activity">
			{tabs}
			<div className="kb-activity__filters">
				<Chips
					label="Run status"
					value={status}
					onChange={(next) => setStatus(next as RunStatus | "all")}
					items={[
						{ value: "all", label: "All" },
						{ value: "running", label: "Running" },
						{ value: "succeeded", label: "Done" },
						{ value: "failed", label: "Failed" },
						{ value: "stopped", label: "Stopped" },
					]}
				/>
				<Select label="Date range" value={range} options={RANGES} onValueChange={setRange} />
			</div>
			{data === undefined && error && (
				<p className="kb-settings__hint">
					The runs could not be loaded.{" "}
					<button type="button" className="kb-link-button" onClick={() => store.reload(key)}>
						Try again
					</button>
				</p>
			)}
			{data !== undefined && (
				<RunHistory
					runs={runs}
					label={(run) => bots?.bots.find((b) => b.id === run.botId)?.name ?? "A bot"}
					onChange={() => store.reload(key)}
					// A run's transcript is its bot's chat.
					onOpen={(run) => navigate(`/bots/${encodeURIComponent(run.botId)}`)}
				/>
			)}
		</div>
	);
}

const KIND_ICON: Record<SecurityEvent["kind"], ReactNode> = {
	"sign-in": <LogIn size={14} />,
	vault: <KeyRound size={14} />,
	app: <Plug size={14} />,
	approvals: <ShieldCheck size={14} />,
	provider: <AppWindow size={14} />,
	coding: <Code2 size={14} />,
	data: <Database size={14} />,
	"api-key": <Terminal size={14} />,
};
const KIND_LABEL: Record<SecurityEvent["kind"], string> = {
	"sign-in": "Sign-in",
	vault: "Vault",
	app: "Apps",
	approvals: "Approvals",
	provider: "AI providers",
	coding: "Coding",
	data: "Your data",
	"api-key": "API keys",
};

/** The account's security log: who signed in, which credentials were added, used and removed, what was connected. */
function SecurityLog({ botName }: { botName: (id: string) => string | undefined }) {
	const { data, error, reload } = useResource("security-events", (api) => api.listSecurityEvents({}));
	// A log is read for what just happened: fetched again each time the tab opens.
	useEffect(() => void reload(), [reload]);
	if (!data) return <NotLoaded error={error} onRetry={reload} />;
	if (data.events.length === 0)
		return (
			<p className="kb-set-section__hint">
				Nothing yet. Sign-ins, credentials and connections are listed here as they happen.
			</p>
		);
	return (
		<SettingsCard>
			{data.events.map((event) => (
				<SettingsRow
					key={event.id}
					title={
						<span className="kb-security__title">
							<span className="kb-security__icon" aria-hidden>
								{KIND_ICON[event.kind]}
							</span>
							{event.text}
						</span>
					}
					hint={[KIND_LABEL[event.kind], event.botId ? botName(event.botId) : undefined, formatStamp(event.at)]
						.filter(Boolean)
						.join(" · ")}
				/>
			))}
		</SettingsCard>
	);
}
