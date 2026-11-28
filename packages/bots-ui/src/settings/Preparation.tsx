// Automatic preparation for every bot that has it on: pause it, say what to watch for in your own words, set quiet
// hours when nudges wait, and the monthly allowance it may spend, with what it spent this month.
import type { PreparationSettings } from "@knightcode/bots-protocol";
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Input, Textarea } from "../primitives/Input.tsx";
import { Toggle } from "../primitives/Toggle.tsx";
import { useResource, useStore } from "../state/store.ts";
import { NotLoaded, SettingsCard, SettingsRow, SettingsSection } from "./parts.tsx";

const RESOURCE = "preparation-settings";

/** The preparation page. */
export function Preparation() {
	const store = useStore();
	const { data, error, reload } = useResource(RESOURCE, (api) => api.getPreparationSettings({}));
	const [rule, setRule] = useState<string>();
	const [allowance, setAllowance] = useState<string>();
	const save = (patch: Partial<PreparationSettings>) =>
		void store.api.updatePreparationSettings(patch).then(() => store.reload(RESOURCE));
	if (!data) return <NotLoaded error={error} onRetry={reload} />;
	const { settings, spentUsd } = data;
	const quiet = settings.quietHours;
	return (
		<>
			<SettingsSection hint="Bots with Automatic preparation on read their apps on their own, prepare drafts for things that need you, and nudge you when one is worth an interruption. Turn it on in each bot's settings.">
				<SettingsCard>
					<SettingsRow
						first
						title="Pause preparation"
						hint="Stops source checks, nudges and the tasks preparation would start. Routines and your own chats keep running."
						control={
							<Toggle
								label="Pause preparation"
								checked={settings.paused}
								onCheckedChange={(paused) => save({ paused })}
							/>
						}
					/>
				</SettingsCard>
			</SettingsSection>
			<SettingsSection
				title="What to watch for"
				hint="In your own words. Without it, bots prepare only for clear open needs."
			>
				<SettingsCard>
					<div className="kb-set-pad">
						<Textarea
							aria-label="What to watch for"
							rows={3}
							maxLength={2000}
							placeholder="Flag any invoice that is overdue. Tell me when a client asks for a meeting."
							value={rule ?? settings.rule}
							onChange={(event) => setRule(event.target.value)}
						/>
						{rule !== undefined && rule !== settings.rule && (
							<div className="kb-set-inline">
								<Button variant="primary" size="sm" onClick={() => save({ rule: rule.trim() })}>
									Save
								</Button>
							</div>
						)}
					</div>
				</SettingsCard>
			</SettingsSection>
			<SettingsSection
				title="Quiet hours"
				hint="Nudges wait until they end, unless something important is due before then."
			>
				<SettingsCard>
					<SettingsRow
						title="Quiet hours"
						control={
							<Toggle
								label="Quiet hours"
								checked={quiet.enabled}
								onCheckedChange={(enabled) => save({ quietHours: { ...quiet, enabled } })}
							/>
						}
					/>
					{quiet.enabled && (
						<SettingsRow
							title="From and to"
							hint="In your account's time zone."
							control={
								<div className="kb-set-inline">
									<input
										type="time"
										aria-label="Quiet hours start"
										value={quiet.start}
										onChange={(event) =>
											event.target.value && save({ quietHours: { ...quiet, start: event.target.value } })
										}
									/>
									<input
										type="time"
										aria-label="Quiet hours end"
										value={quiet.end}
										onChange={(event) =>
											event.target.value && save({ quietHours: { ...quiet, end: event.target.value } })
										}
									/>
								</div>
							}
						/>
					)}
				</SettingsCard>
			</SettingsSection>
			<SettingsSection title="Monthly allowance" hint="What automatic preparation may spend each month, in US dollars.">
				<SettingsCard>
					<SettingsRow
						title="Allowance"
						hint={`Spent this month: $${spentUsd.toFixed(2)}`}
						control={
							<div className="kb-set-inline">
								<Input
									aria-label="Monthly allowance in US dollars"
									type="number"
									min={0}
									max={1000}
									step={1}
									value={allowance ?? String(settings.allowanceUsd)}
									onChange={(event) => setAllowance(event.target.value)}
								/>
								{allowance !== undefined &&
									Number(allowance) !== settings.allowanceUsd &&
									Number.isFinite(Number(allowance)) && (
										<Button
											variant="primary"
											size="sm"
											onClick={() => save({ allowanceUsd: Math.min(1000, Math.max(0, Number(allowance))) })}
										>
											Save
										</Button>
									)}
							</div>
						}
					/>
				</SettingsCard>
			</SettingsSection>
		</>
	);
}
