// A routine's standing grant: which actions, on which targets, within which limits. A run started by outside text (a
// webhook, an email, a GitHub event) may act only within it; outside text never widens it.
import type { Grant } from "@knightcode/bots-protocol";
import { Input } from "../primitives/Input.tsx";
import { Checkbox } from "../primitives/Checkbox.tsx";
import { useId } from "react";

const ACTIONS: [string, string][] = [
	["github.comment", "Comment on GitHub issues and pull requests"],
	["email.send", "Send email"],
];

/** The grant fields. */
export function GrantEditor({ value, onChange }: { value: Grant; onChange: (grant: Grant) => void }) {
	const toggle = (action: string, on: boolean) =>
		onChange({ ...value, actions: on ? [...value.actions, action] : value.actions.filter((a) => a !== action) });
	const targetsHint = useId();
	const number = (text: string) => (text.trim() ? Math.max(0, Math.floor(Number(text))) || 0 : undefined);
	return (
		<fieldset className="kb-grant">
			<legend className="kb-settings__label">Allowed actions</legend>
			<p className="kb-settings__hint">
				When outside text starts a run (a webhook, an email, a GitHub event), the bot may only do these.
			</p>
			<div className="kb-trigger__checks">
				{ACTIONS.map(([action, text]) => (
					<label key={action} className="kb-recipe__check">
						<Checkbox checked={value.actions.includes(action)} onCheckedChange={(checked) => toggle(action, checked)} />
						<span>{text}</span>
					</label>
				))}
			</div>
			<label className="kb-settings__field">
				<span className="kb-settings__label kb-grant__label">Only on these targets</span>
				<Input
					placeholder="owner/repo, #channel"
					aria-describedby={targetsHint}
					value={value.targets.join(", ")}
					onChange={(e) =>
						onChange({
							...value,
							targets: e.target.value
								.split(",")
								.map((s) => s.trim())
								.filter(Boolean),
						})
					}
				/>
				<span id={targetsHint} className="kb-settings__hint">
					Separate them with commas. The actions above run only on targets listed here.
				</span>
			</label>
			<div className="kb-grant__limits">
				<label className="kb-settings__field">
					<span className="kb-settings__label kb-grant__label">Actions per day, at most</span>
					<Input
						placeholder="No limit"
						inputMode="numeric"
						value={value.limits.perDay ?? ""}
						onChange={(e) => onChange({ ...value, limits: { ...value.limits, perDay: number(e.target.value) } })}
					/>
				</label>
				<label className="kb-settings__field">
					<span className="kb-settings__label kb-grant__label">Actions per run, at most</span>
					<Input
						placeholder="No limit"
						inputMode="numeric"
						value={value.limits.perRun ?? ""}
						onChange={(e) => onChange({ ...value, limits: { ...value.limits, perRun: number(e.target.value) } })}
					/>
				</label>
			</div>
		</fieldset>
	);
}
