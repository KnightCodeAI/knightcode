// Approvals: the mode (Ask by default, Auto review with a reviewer model you choose, or Never ask), the Always allow,
// Always ask and Block lists of exact tools or sites (a card's Always allow is narrowed to its bot and target), and a
// preview of what happens to an action. A rule being added shows what it would have changed over the last 30 days.
import { type ApprovalSettings, type Rule, ruleApplies, ruleText } from "@knightcode/bots-protocol";
import { Plus, X } from "../icons/index.ts";
import { useEffect, useState } from "react";
import { ModelPicker, useModels } from "../bot/ModelPicker.tsx";
import { Button } from "../primitives/Button.tsx";
import { Input, Textarea } from "../primitives/Input.tsx";
import { Toggle } from "../primitives/Toggle.tsx";
import { useBots, useResource, useStore } from "../state/store.ts";
import { NotLoaded, SettingsCard, SettingsRow, SettingsSection } from "./parts.tsx";

/** What happens to `target` (a tool name or a site) under `settings`, in words. */
export function previewAction(
	settings: Pick<ApprovalSettings, "mode" | "allow" | "block" | "ask">,
	target: string,
): string {
	const value = target.trim();
	if (!value) return "";
	// The server's own matcher, given the text as both: a tool rule compares the name, a site rule the host. Rules
	// narrowed to one target or one bot are not the whole answer for a bare tool, so they are named after it.
	const action = { tool: value, target: value };
	const broad = (rule: Rule) => rule.target === undefined && rule.botId === undefined;
	const matches = (rule: Rule) => broad(rule) && ruleApplies(rule, action);
	const narrowed = settings.allow.filter((rule) => !broad(rule) && rule.kind === "tool" && rule.value === value);
	const also = narrowed.length
		? ` Always allow covers it for ${narrowed.map((rule) => rule.target ?? "one bot").join(", ")}.`
		: "";
	if (settings.block.some(matches)) return "Refused: it is on the Block list, in every mode.";
	if ((settings.ask ?? []).some(matches)) return "Asks first: it is on the Always ask list, in every mode.";
	if (settings.allow.some(matches)) return "Runs without asking: it is on the Always allow list.";
	if (settings.mode === "never")
		return "Runs without asking in runs you start; outside text still asks unless a routine's grant covers it.";
	if (settings.mode === "auto")
		return `The reviewer passes it if it fits what you asked; otherwise, or if unsure, it asks.${also}`;
	return `Asks first, since it changes something.${also}`;
}

/** The approvals page. */
export function Approvals() {
	const store = useStore();
	const { data, error, reload } = useResource("approval-settings", (api) => api.getApprovalSettings({}));
	const models = useModels();
	const bots = useBots().data?.bots ?? [];
	const botName = (id: string) => bots.find((bot) => bot.id === id)?.name ?? "one bot";
	const [preview, setPreview] = useState("");
	const [rules, setRules] = useState<string>();
	const save = (patch: Partial<ApprovalSettings>) =>
		void store.api.updateApprovalSettings(patch).then(() => store.reload("approval-settings"));
	if (!data) return <NotLoaded error={error} onRetry={reload} />;
	return (
		<>
			<SettingsSection>
				<SettingsCard>
					<SettingsRow
						first
						title="Auto-Review"
						hint="A reviewer model passes actions that fit your request, else asks."
						control={
							<Toggle
								label="Auto-Review"
								dataRef="toggle"
								checked={data.mode === "auto"}
								onCheckedChange={(on) => save({ mode: on ? "auto" : "ask" })}
							/>
						}
					/>
				</SettingsCard>
			</SettingsSection>
			<SettingsSection
				title="Your rules"
				hint="In your own words, for every bot, chat and routine. A rule to ask first holds even in Never ask."
			>
				<SettingsCard>
					<div className="kb-set-pad">
						<Textarea
							aria-label="Your rules"
							rows={4}
							maxLength={4000}
							placeholder={
								"Always ask before emailing anyone outside my company.\nNever spend more than $50 without asking."
							}
							value={rules ?? data.rules ?? ""}
							onChange={(e) => setRules(e.target.value)}
						/>
						{rules !== undefined && rules !== (data.rules ?? "") && (
							<div className="kb-set-inline">
								<Button variant="primary" size="sm" onClick={() => void save({ rules: rules.trim() })}>
									Save rules
								</Button>
							</div>
						)}
					</div>
				</SettingsCard>
			</SettingsSection>
			<RuleList
				title="Always allow"
				hint="These run without asking. Always allow on a card adds the action for that bot and target only."
				list="allow"
				rules={data.allow}
				botName={botName}
				onChange={(allow) => save({ allow })}
			/>
			<RuleList
				title="Always ask"
				hint="These ask you first in every mode, even in Never ask or a routine's grant."
				list="ask"
				rules={data.ask ?? []}
				botName={botName}
				onChange={(ask) => save({ ask })}
			/>
			<RuleList
				title="Block"
				hint="Refused without a card, in every mode."
				list="block"
				rules={data.block}
				botName={botName}
				onChange={(block) => save({ block })}
			/>
			<SettingsSection title="More">
				<SettingsCard>
					{data.mode === "auto" && models.length > 0 && (
						<SettingsRow
							title="Reviewer model"
							hint="Asks you whenever it errors or is unsure."
							control={
								<ModelPicker
									label="Reviewer model"
									value={data.reviewer ?? null}
									onChange={(m) => m && save({ reviewer: m })}
								/>
							}
						/>
					)}
					{data.mode === "auto" && models.length > 1 && (
						<SettingsRow
							title="Backup reviewer"
							hint="Decides when the reviewer model does not answer. Without one, those actions ask you."
							control={
								<ModelPicker
									label="Backup reviewer"
									none="None"
									value={data.reviewerBackup ?? null}
									onChange={(m) =>
										void store.api
											.updateApprovalSettings({ reviewerBackup: m })
											.then(() => store.reload("approval-settings"))
									}
								/>
							}
						/>
					)}
					<SettingsRow
						title="Never ask"
						hint="Runs every action in runs you start. Outside text never gets more than a routine's grant."
						control={
							<Toggle
								label="Never ask"
								checked={data.mode === "never"}
								onCheckedChange={(on) => save({ mode: on ? "never" : "ask" })}
							/>
						}
					/>
				</SettingsCard>
			</SettingsSection>
			<SettingsSection title="Preview" hint="Type a tool or a site to see what would happen.">
				<SettingsCard>
					<div className="kb-set-pad">
						<Input
							aria-label="Tool or site"
							placeholder="github.comment or https://example.com"
							value={preview}
							onChange={(e) => setPreview(e.target.value)}
						/>
						{preview.trim() && (
							<p className="kb-set-row__hint" role="status">
								{previewAction(data, preview)}
							</p>
						)}
					</div>
				</SettingsCard>
			</SettingsSection>
		</>
	);
}

/** A rule's second line: what it names, and the bot it is narrowed to. */
export function ruleHint(rule: Rule, botName: (id: string) => string): string {
	const kind = rule.kind === "site" ? "Site" : "Tool";
	return rule.botId ? `${kind} · ${botName(rule.botId)} only` : `${kind} · every bot`;
}

const PLACE_WORDS = {
	refused: "refused",
	asks: "asked first",
	runs: "run without asking",
	mode: "left to your mode",
} as const;

/** What a rule being added would have changed, read from the server a moment after the owner stops typing. */
function useReplay(
	list: "allow" | "ask" | "block",
	value: string,
	botName: (id: string) => string,
): string | undefined {
	const store = useStore();
	const [said, setSaid] = useState<string>();
	useEffect(() => {
		const trimmed = value.trim();
		setSaid(undefined);
		if (!trimmed) return;
		const timer = setTimeout(() => {
			const kind = /^https?:\/\//.test(trimmed) ? "site" : "tool";
			void store.api
				.replayApprovalRule({ list, rule: { kind, value: trimmed } })
				.then(({ checked, total, changed }) => {
					if (checked === 0) return setSaid("No actions in the last 30 days to check it against.");
					if (total === 0) return setSaid(`It would not have changed any of the last ${checked} actions.`);
					const shown = changed
						.slice(0, 3)
						.map(
							(item) =>
								`"${item.title}" (${botName(item.botId)}): ${PLACE_WORDS[item.before]} → ${PLACE_WORDS[item.after]}`,
						)
						.join("; ");
					setSaid(
						`Over the last 30 days it would have changed ${total} of ${checked} actions: ${shown}${total > 3 ? "; and more" : ""}.`,
					);
				})
				.catch(() => setSaid(undefined));
		}, 400);
		return () => clearTimeout(timer);
	}, [store, list, value, botName]);
	return said;
}

function RuleList({
	title,
	hint,
	list,
	rules,
	botName,
	onChange,
}: {
	title: string;
	hint: string;
	list: "allow" | "ask" | "block";
	rules: Rule[];
	botName: (id: string) => string;
	onChange: (rules: Rule[]) => void;
}) {
	const [adding, setAdding] = useState(false);
	const [value, setValue] = useState("");
	const replay = useReplay(list, adding ? value : "", botName);
	const add = () => {
		const trimmed = value.trim();
		if (!trimmed) return;
		const kind = /^https?:\/\//.test(trimmed) ? "site" : "tool";
		onChange([...rules, { id: `rule-${Date.now()}`, kind, value: trimmed }]);
		setValue("");
		setAdding(false);
	};
	return (
		<SettingsSection
			title={title}
			hint={hint}
			action={
				<Button
					variant="secondary"
					size="sm"
					className="kb-set-add"
					data-ref="add-rule"
					aria-label={`Add rule to ${title}`}
					onClick={() => setAdding(true)}
				>
					<Plus size={12} /> Add rule
				</Button>
			}
		>
			{rules.length === 0 && !adding && <p className="kb-set-section__hint">No rules yet.</p>}
			{(rules.length > 0 || adding) && (
				<SettingsCard>
					{rules.map((rule) => (
						<SettingsRow
							key={rule.id}
							title={ruleText(rule)}
							hint={ruleHint(rule, botName)}
							control={
								<button
									type="button"
									className="kb-hover-actions__button"
									aria-label={`Remove ${ruleText(rule)}`}
									onClick={() => onChange(rules.filter((r) => r.id !== rule.id))}
								>
									<X size={14} />
								</button>
							}
						/>
					))}
					{adding && (
						<form
							className="kb-set-pad kb-set-inline"
							onSubmit={(event) => {
								event.preventDefault();
								add();
							}}
						>
							<Input
								autoFocus
								aria-label={`New ${title} rule`}
								placeholder="A tool name, or a site starting with https://"
								value={value}
								onChange={(e) => setValue(e.target.value)}
							/>
							<Button variant="primary" size="sm" type="submit" disabled={!value.trim()}>
								Add
							</Button>
						</form>
					)}
					{adding && replay && (
						<p className="kb-set-row__hint kb-set-pad" role="status" data-ref="rule-replay">
							{replay}
						</p>
					)}
				</SettingsCard>
			)}
		</SettingsSection>
	);
}
