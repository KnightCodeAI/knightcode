// AI providers: the models your bots use come from your own accounts. Sign-ins run in the desktop app (it signs in
// again for the cloud, never copying local tokens); API keys are entered here and stored in the vault.
import type { ProviderConnection, SignInState } from "@knightcode/bots-protocol";
import { useEffect, useState } from "react";
import { useDesktopHost } from "../platform.ts";
import { Button } from "../primitives/Button.tsx";
import { Input } from "../primitives/Input.tsx";
import { useToast } from "../primitives/Toast.tsx";
import { useResource, useStore } from "../state/store.ts";
import { SettingsCard, SettingsRow, SettingsSection } from "./parts.tsx";

const STATUS: Record<ProviderConnection["status"], string> = {
	connected: "Connected",
	reconnect: "Reconnect needed",
	available: "Not connected",
	unavailable: "Not available yet",
};

/** The provider list. */
export function ConnectProviders() {
	const store = useStore();
	const { data } = useResource("providers", (api) => api.listProviders({}));
	const refresh = () => {
		store.reload("providers");
		store.reload("models");
	};
	return (
		<SettingsSection
			title="AI providers"
			hint="Your bots run on your own provider accounts. You pay the provider directly."
		>
			<SettingsCard>
				{(data?.providers ?? []).map((provider) => (
					<ProviderRow key={provider.provider} provider={provider} onChange={refresh} />
				))}
			</SettingsCard>
		</SettingsSection>
	);
}

function ProviderRow({ provider, onChange }: { provider: ProviderConnection; onChange: () => void }) {
	const store = useStore();
	const toast = useToast();
	const desktop = useDesktopHost();
	const failed = (error: unknown) =>
		toast({ text: `${provider.name}: ${error instanceof Error ? error.message : "that did not work"}` });
	const [key, setKey] = useState("");
	const [settings, setSettings] = useState<Record<string, string>>({});
	const [signingIn, setSigningIn] = useState(false);
	const [step, setStep] = useState<SignInState>();
	const [code, setCode] = useState("");
	const show = (next: SignInState) => {
		setStep(next.status === "waiting" ? next : undefined);
		if (next.status === "connected") onChange();
		if (next.status === "failed") failed(new Error(next.error ?? "the sign-in did not finish"));
		// The cloud no longer holds it (a restart, or it timed out): say so rather than quietly resetting the row.
		if (next.status === "idle") failed(new Error("the sign-in stopped, so start it again"));
	};
	const waiting = step !== undefined;
	useEffect(() => {
		if (!waiting) return;
		const timer = setInterval(
			() => void store.api.readSignIn({ provider: provider.provider }).then(show, failed),
			2000,
		);
		return () => clearInterval(timer);
	}, [waiting, provider.provider]);
	const connected = provider.status === "connected";
	const hint = [
		STATUS[provider.status],
		provider.note,
		step?.instructions,
		provider.signIn && !desktop && !provider.webSignIn && !connected && "Subscription sign-in is in the desktop app.",
	]
		.filter(Boolean)
		.join(" · ");
	const fields = provider.fields ?? [];
	const ready = key && fields.every((field) => field.optional || settings[field.name]);
	const canSignIn = provider.signIn && (desktop || provider.webSignIn);
	const signInButton = canSignIn && (
		<Button
			variant="subtle"
			size="sm"
			disabled={signingIn}
			onClick={() => {
				setSigningIn(true);
				const started = desktop
					? desktop.connectProvider(provider.provider).then(onChange)
					: store.api.beginSignIn({ provider: provider.provider }).then(show);
				void started.catch(failed).finally(() => setSigningIn(false));
			}}
		>
			{signingIn ? (desktop ? "Waiting for the browser…" : "Starting…") : "Sign in"}
		</Button>
	);
	let control;
	if (step)
		control = (
			<div className="kb-set-signin">
				{step.url && (
					<a href={step.url} target="_blank" rel="noopener noreferrer">
						Open {provider.name} sign-in
					</a>
				)}
				{step.code && <code aria-label="Code to enter">{step.code}</code>}
				{step.needsCode && (
					<form
						className="kb-set-inline"
						onSubmit={(event) => {
							event.preventDefault();
							if (!code) return;
							void store.api.answerSignIn({ provider: provider.provider, value: code }).then(show, failed);
							setCode("");
						}}
					>
						<Input
							autoComplete="off"
							aria-label={`${provider.name} sign-in code`}
							placeholder="Paste the code"
							value={code}
							onChange={(e) => setCode(e.target.value)}
						/>
						<Button variant="subtle" size="sm" type="submit" disabled={!code}>
							Continue
						</Button>
					</form>
				)}
				<Button
					variant="subtle"
					size="sm"
					onClick={() => {
						setStep(undefined);
						void store.api.cancelSignIn({ provider: provider.provider }).catch(failed);
					}}
				>
					Cancel
				</Button>
			</div>
		);
	else if (connected)
		control = (
			<Button
				variant="subtle"
				size="sm"
				onClick={() => void store.api.disconnectProvider({ provider: provider.provider }).then(onChange, failed)}
			>
				Disconnect
			</Button>
		);
	else if (provider.status === "unavailable") control = undefined;
	else if (provider.kind === "api_key")
		control = (
			<form
				className="kb-set-inline kb-set-inline--wrap"
				onSubmit={(event) => {
					event.preventDefault();
					if (!ready) return;
					void store.api.connectProvider({ provider: provider.provider, apiKey: key, env: settings }).then(() => {
						setKey("");
						setSettings({});
						onChange();
					}, failed);
				}}
			>
				{fields.map((field) => (
					<Input
						key={field.name}
						aria-label={`${provider.name} ${field.label}`}
						placeholder={field.optional ? `${field.label} (optional)` : field.label}
						value={settings[field.name] ?? ""}
						onChange={(e) => setSettings({ ...settings, [field.name]: e.target.value })}
					/>
				))}
				<Input
					type="password"
					autoComplete="off"
					aria-label={`${provider.name} API key`}
					placeholder="API key"
					value={key}
					onChange={(e) => setKey(e.target.value)}
				/>
				<Button variant="subtle" size="sm" type="submit" disabled={!ready}>
					Save
				</Button>
				{signInButton}
			</form>
		);
	else if (provider.signIn) control = signInButton || undefined;
	else
		control = (
			<Button
				variant="subtle"
				size="sm"
				onClick={() => void store.api.connectProvider({ provider: provider.provider }).then(onChange, failed)}
			>
				{provider.status === "reconnect" ? "Reconnect" : "Connect"}
			</Button>
		);
	return <SettingsRow title={provider.name} hint={hint} control={control} />;
}
