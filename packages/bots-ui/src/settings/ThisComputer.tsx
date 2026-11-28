// "Let bots use this computer" (spec section 14), in the desktop app only: off by default, turned on after the app's
// native warning, off again at once. Bots ask on this computer before their first command in a session. Below it, on
// every device, the apps bots' steps on the owner's screen stop in front of: the built-in kinds, then the owner's list.
import { KEPT_OUT_MAX, keptOutAppName } from "@knightcode/bots-protocol";
import { useEffect, useState } from "react";
import { X } from "../icons/index.ts";
import { useDesktopHost } from "../platform.ts";
import { Button } from "../primitives/Button.tsx";
import { Input } from "../primitives/Input.tsx";
import { Toggle } from "../primitives/Toggle.tsx";
import { useResource, useStore } from "../state/store.ts";
import { SettingsCard, SettingsRow, SettingsSection } from "./parts.tsx";

export function ThisComputer() {
	const desktop = useDesktopHost();
	const [enabled, setEnabled] = useState<boolean>();
	useEffect(() => {
		void desktop?.computerAccess.enabled().then(setEnabled);
	}, [desktop]);
	return (
		<>
			{desktop && enabled !== undefined && (
				<SettingsSection title="This computer" hint="Bots ask here before their first command in a session.">
					<SettingsCard>
						<SettingsRow
							first
							title="Let bots use this computer"
							hint="Commands run with your full access. There is no sandbox."
							control={
								<Toggle
									label="Let bots use this computer"
									checked={enabled}
									onCheckedChange={(next) => void desktop.computerAccess.set(next).then(setEnabled)}
								/>
							}
						/>
					</SettingsCard>
				</SettingsSection>
			)}
			<KeptOutApps />
		</>
	);
}

/** The apps a bot never clicks, types or scrolls in on the owner's own screen. */
function KeptOutApps() {
	const store = useStore();
	const { data: account } = useResource("account", (api) => api.getAccount({}));
	const [draft, setDraft] = useState("");
	const [problem, setProblem] = useState<string>();
	if (!account) return null;
	const apps = account.keptOutApps ?? [];
	const save = (next: string[]) =>
		store.api
			.updateAccount({ keptOutApps: next })
			.then(() => store.reload("account"))
			.catch(() => setProblem("That did not save. Try again."));
	const add = () => {
		const name = keptOutAppName(draft);
		if (!name) {
			setProblem("Use the app's name as Task Manager shows it on the Details tab, like slack or code.");
			return;
		}
		setProblem(undefined);
		setDraft("");
		if (apps.includes(name)) return;
		if (apps.length >= KEPT_OUT_MAX) {
			setProblem(`You can list up to ${KEPT_OUT_MAX} apps. Remove one first.`);
			return;
		}
		void save([...apps, name]);
	};
	return (
		<SettingsSection
			title="Apps bots stay out of"
			hint="When a bot works on your screen through the desktop app, it stops before acting in these apps and asks you to do that step."
		>
			<SettingsCard>
				<SettingsRow
					title="Always"
					hint="Terminals and script runners, system settings and security prompts, password managers, and KnightCode itself."
				/>
				<div className="kb-set-pad kb-kept-out" data-ref="kept-out">
					<span className="kb-set-row__title">Also these</span>
					{apps.length > 0 ? (
						<ul className="kb-kept-out__list" aria-label="Apps you keep bots out of">
							{apps.map((app) => (
								<li key={app} className="kb-chip">
									<span className="kb-chip__label">{app}</span>
									<button
										type="button"
										className="kb-chip__remove"
										aria-label={`Let bots act in ${app} again`}
										onClick={() => void save(apps.filter((other) => other !== app))}
									>
										<X size={12} />
									</button>
								</li>
							))}
						</ul>
					) : (
						<span className="kb-set-row__hint">None yet. Add a chat app, your bank's app, or anything else.</span>
					)}
					<form
						className="kb-set-inline"
						onSubmit={(event) => {
							event.preventDefault();
							add();
						}}
					>
						<Input
							aria-label="App to keep bots out of"
							placeholder="slack"
							value={draft}
							onChange={(event) => {
								setDraft(event.target.value);
								setProblem(undefined);
							}}
						/>
						<Button size="sm" type="submit" disabled={!draft.trim()}>
							Add
						</Button>
					</form>
					{problem && (
						<span className="kb-kept-out__problem" role="alert">
							{problem}
						</span>
					)}
				</div>
			</SettingsCard>
		</SettingsSection>
	);
}
