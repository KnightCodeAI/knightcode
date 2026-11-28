// Coding: what bots need to change code for you. The GitHub App (installed on GitHub, on the repositories you choose)
// lets a bot push a branch and open a pull request in its own name; the model is one from a provider you signed in to,
// shared by every run.
import type { CodingSettings } from "@knightcode/bots-protocol";
import { Building2, ExternalLink, UserRound } from "../icons/index.ts";
import { useEffect } from "react";
import { ModelPicker, useModels } from "../bot/ModelPicker.tsx";
import { Button } from "../primitives/Button.tsx";
import { navigate } from "../shell/routes.ts";
import { useResource, useStore } from "../state/store.ts";
import { NotLoaded, SettingsCard, SettingsRow, SettingsSection } from "./parts.tsx";

const KEY = "coding-settings";

/** "Add GitHub App" in the page's header: opens GitHub's install page. */
export function AddGitHubApp() {
	const { data } = useResource(KEY, (api) => api.getCodingSettings({}));
	if (!data?.installUrl) return null;
	return (
		<Button variant="primary" size="sm" className="kb-set-header-button" onClick={() => openInstall(data)}>
			Add GitHub App
		</Button>
	);
}

const openInstall = (data: CodingSettings) =>
	data.installUrl && window.open(data.installUrl, "_blank", "noopener,noreferrer");

export function Coding() {
	const store = useStore();
	const { data, error, reload } = useResource(KEY, (api) => api.getCodingSettings({}));
	const models = useModels();
	// Installing happens on GitHub: coming back to this window shows the new installation.
	useEffect(() => {
		const onFocus = () => store.reload(KEY);
		window.addEventListener("focus", onFocus);
		return () => window.removeEventListener("focus", onFocus);
	}, [store]);
	if (!data) return <NotLoaded error={error} onRetry={reload} />;
	const usable = models.filter((model) => data.signedIn.includes(model.provider));
	return (
		<>
			<p className="kb-set-section__hint kb-coding-settings__intro">
				Bots can have KnightCode change code in your GitHub repositories. It works on the bot's computer, commits in the
				bot's own name, and the bot opens a pull request for you to review. Your approval rules apply.
			</p>
			<SettingsSection
				title="GitHub"
				hint="The KnightCode Bots app reaches only the repositories you choose on GitHub."
			>
				<SettingsCard>
					{!data.installUrl ? (
						<SettingsRow title="Not available" hint="This server has no GitHub App set up." />
					) : (
						<>
							{!data.githubLinked && (
								<SettingsRow
									first
									title="Sign in with GitHub first"
									hint="An installation finds your account through your GitHub sign-in."
									control={
										<Button
											variant="subtle"
											size="sm"
											onClick={() => navigate({ name: "settings", section: "account" })}
										>
											Open Sign-in
										</Button>
									}
								/>
							)}
							{data.installations.map((installation, index) => (
								<SettingsRow
									key={installation.id}
									first={index === 0 && data.githubLinked}
									title={
										<span className="kb-coding-settings__account">
											{installation.organization ? (
												<Building2 size={14} aria-hidden />
											) : (
												<UserRound size={14} aria-hidden />
											)}{" "}
											{installation.account}
										</span>
									}
									hint={`${installation.organization ? "Organization" : "Personal account"} · ${installation.repositories === "all" ? "All repositories" : "Selected repositories"}`}
									control={
										<a className="kb-pill" href={installation.manageUrl} target="_blank" rel="noreferrer noopener">
											Manage <ExternalLink size={12} aria-hidden />
										</a>
									}
								/>
							))}
							{data.installations.length === 0 && (
								<SettingsRow
									first={data.githubLinked}
									title="Not installed yet"
									hint="Install the app on GitHub and choose the repositories bots may work in."
									control={
										<Button variant="primary" size="sm" disabled={!data.githubLinked} onClick={() => openInstall(data)}>
											Add GitHub App
										</Button>
									}
								/>
							)}
						</>
					)}
				</SettingsCard>
			</SettingsSection>
			<SettingsSection
				title="Model for coding runs"
				hint="From a provider you signed in to, such as a Claude or ChatGPT subscription. One sign-in serves every run at once; it never leaves KnightCode Bots."
			>
				<SettingsCard>
					{data.signedIn.length === 0 ? (
						<SettingsRow
							title="No sign-in yet"
							hint="Sign in to a provider under AI providers. API keys are not used for coding runs."
							control={
								<Button variant="subtle" size="sm" onClick={() => navigate({ name: "settings", section: "providers" })}>
									Open AI providers
								</Button>
							}
						/>
					) : (
						<SettingsRow
							title="Model"
							hint={!data.model ? "Each bot's own model, when it is from a provider you signed in to." : undefined}
							control={
								<ModelPicker
									label="Model for coding runs"
									none="Each bot's own model"
									models={usable}
									value={data.model ?? null}
									onChange={(model) =>
										void store.api.setCodingModel({ model }).then((settings) => store.set(KEY, () => settings))
									}
								/>
							}
						/>
					)}
				</SettingsCard>
			</SettingsSection>
		</>
	);
}
