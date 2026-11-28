// AI providers: the models your bots use come from your own accounts. Sign-ins run in the desktop app (it signs in
// again for the cloud, never copying local tokens); API keys are entered here and stored in the vault.
import type { ProviderConnection, SignInState } from "@knightcode/bots-protocol";
import { Search } from "../icons/index.ts";
import { useEffect, useState } from "react";
import { useDesktopHost } from "../platform.ts";
import { Button } from "../primitives/Button.tsx";
import { Confirm } from "../primitives/Confirm.tsx";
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

/** What each provider is, in a line. Providers missing here (new ones, dev models) show no line. */
const ABOUT: Record<string, string> = {
	agentrouter: "A gateway: one key for models from several labs.",
	"amazon-bedrock": "Models from several labs through your AWS account.",
	"ant-ling": "Ant Group's Ling models.",
	anthropic: "Claude models. Sign in with a Claude subscription, or use an API key.",
	azure: "OpenAI models deployed in your own Azure account.",
	baseten: "Open-weight models hosted by Baseten.",
	cerebras: "Open-weight models on Cerebras' fast inference.",
	"cloudflare-ai-gateway": "Other providers' models, routed through your Cloudflare AI Gateway.",
	"cloudflare-workers-ai": "Open-weight models running on Cloudflare's network.",
	deepseek: "DeepSeek's own models.",
	fireworks: "Open-weight models hosted by Fireworks AI.",
	"github-copilot": "The models in your GitHub Copilot subscription.",
	google: "Gemini models through Google AI Studio.",
	"google-vertex": "Gemini and partner models through your Google Cloud project.",
	groq: "Open-weight models on Groq's fast inference.",
	huggingface: "Open models through Hugging Face's inference router.",
	"kimi-coding": "Kimi models from a Kimi For Coding subscription.",
	meta: "Meta's Llama models.",
	minimax: "MiniMax's models.",
	"minimax-cn": "MiniMax's models, China endpoint.",
	mistral: "Mistral's models.",
	moonshotai: "Moonshot AI's Kimi models.",
	"moonshotai-cn": "Moonshot AI's Kimi models, China endpoint.",
	nvidia: "Models hosted in NVIDIA's API catalog.",
	openai: "GPT models. A ChatGPT subscription signs in from the desktop app.",
	"openai-codex": "The older ChatGPT subscription sign-in, kept for existing setups.",
	opencode: "OpenCode Zen: hosted models from several labs.",
	"opencode-go": "OpenCode Go: hosted models from several labs.",
	openrouter: "A gateway: one key for models from many providers.",
	"qwen-token-plan": "Qwen models on an Alibaba Cloud token plan.",
	"qwen-token-plan-cn": "Qwen models on an Alibaba Cloud token plan, China endpoint.",
	"qwen-token-plan-individual": "Qwen models on an individual Alibaba Cloud token plan.",
	together: "Open-weight models hosted by Together AI.",
	typesafe: "Safety classifier models, not chat models.",
	"vercel-ai-gateway": "A gateway: one key for models from many providers, through Vercel.",
	xai: "Grok models from xAI.",
	xiaomi: "Xiaomi's MiMo models.",
	"xiaomi-token-plan-ams": "Xiaomi's MiMo models on a token plan, Amsterdam endpoint.",
	"xiaomi-token-plan-cn": "Xiaomi's MiMo models on a token plan, China endpoint.",
	"xiaomi-token-plan-sgp": "Xiaomi's MiMo models on a token plan, Singapore endpoint.",
	zai: "Z.AI's GLM models.",
	"zai-coding-cn": "Z.AI's GLM models on a coding plan, China endpoint.",
};

/** Whether coding runs can use this provider: they take sign-ins only, never API keys. */
function codingNote(provider: ProviderConnection, signedIn: Set<string>): string | undefined {
	if (signedIn.has(provider.provider)) return "Used by your bots and their coding runs.";
	if (provider.status === "connected")
		return provider.signIn
			? "Used by your bots. For coding runs, disconnect the API key and sign in instead."
			: "Used by your bots. API key only, so coding runs cannot use it.";
	if (provider.signIn) return "Sign in to use it for coding runs too.";
	return undefined;
}

/** The Providers page: how connecting works, then the providers in groups, with a search. */
export function ConnectProviders() {
	const store = useStore();
	const { data } = useResource("providers", (api) => api.listProviders({}));
	const { data: coding } = useResource("coding-settings", (api) => api.getCodingSettings({}));
	const [query, setQuery] = useState("");
	const refresh = () => {
		store.reload("providers");
		store.reload("models");
		store.reload("coding-settings");
		// Connecting a provider can fill the account's default model.
		store.reload("account");
	};
	// Until coding settings load, say nothing about coding rather than guess.
	const signedIn = coding && new Set(coding.signedIn);
	const needle = query.trim().toLowerCase();
	const shown = (data?.providers ?? []).filter(
		(p) => !needle || `${p.name} ${ABOUT[p.provider] ?? ""}`.toLowerCase().includes(needle),
	);
	const isConnected = (p: ProviderConnection) => p.status === "connected" || p.status === "reconnect";
	const groups = [
		{ title: "Connected", items: shown.filter(isConnected) },
		{
			title: "Subscription sign-ins",
			hint: "Sign in with an account you already have. Only sign-ins can run coding tasks.",
			items: shown.filter((p) => !isConnected(p) && p.signIn),
		},
		{
			title: "API keys",
			hint: "Pay per use on the provider's own account. Keys are kept in your vault.",
			items: shown.filter((p) => !isConnected(p) && !p.signIn),
		},
	];
	const row = (provider: ProviderConnection) => (
		<ProviderRow
			key={provider.provider}
			provider={provider}
			coding={signedIn && codingNote(provider, signedIn)}
			onChange={refresh}
		/>
	);
	return (
		<>
			<SettingsSection
				hint="Connect one or more; each provider bills you directly. Pick models for bots under General and for coding under Coding."
				action={
					<label className="kb-vault__search">
						<Search size={14} aria-hidden />
						<input
							type="search"
							aria-label="Search providers"
							placeholder="Search providers"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
						/>
					</label>
				}
			>
				{data && shown.length === 0 && <p className="kb-set-section__hint kb-vault__empty">No providers match.</p>}
			</SettingsSection>
			{groups.map(
				(group) =>
					group.items.length > 0 && (
						<SettingsSection key={group.title} title={group.title} hint={group.hint}>
							<SettingsCard>{group.items.map(row)}</SettingsCard>
						</SettingsSection>
					),
			)}
			{/* The details come after the list: the page is for connecting, and these answer questions afterwards. */}
			<SettingsSection title="How providers work">
				<SettingsCard>
					<SettingsRow
						first
						title="Your accounts, your bill"
						hint="Bots run on the provider accounts you connect here. The provider bills you directly; KnightCode adds nothing to model costs."
					/>
					<SettingsRow
						title="Shared by every bot"
						hint="A connection belongs to your account, so all your bots use it. Disconnecting stops them all at once, coding runs included."
					/>
					<SettingsRow
						title="Sign-in or API key"
						hint="A sign-in uses a subscription you have (such as Claude or ChatGPT) and is kept fresh for you. An API key bills per use. Some sign-ins open only in the desktop app."
					/>
					<SettingsRow
						title="Coding runs"
						hint="Coding runs on the computer use sign-ins only. Each run gets a short-lived pass for one provider; your login itself never leaves KnightCode."
					/>
				</SettingsCard>
			</SettingsSection>
		</>
	);
}

function ProviderRow({
	provider,
	coding,
	onChange,
}: {
	provider: ProviderConnection;
	coding: string | undefined;
	onChange: () => void;
}) {
	const store = useStore();
	const toast = useToast();
	const desktop = useDesktopHost();
	const failed = (error: unknown) =>
		toast({ text: `${provider.name}: ${error instanceof Error ? error.message : "that did not work"}` });
	const [key, setKey] = useState("");
	const [settings, setSettings] = useState<Record<string, string>>({});
	const [signingIn, setSigningIn] = useState(false);
	// Disconnecting reaches every bot at once, so it is confirmed first.
	const [confirming, setConfirming] = useState(false);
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
	const status = [
		STATUS[provider.status],
		step?.instructions,
		provider.signIn && !desktop && !provider.webSignIn && !connected && "Subscription sign-in is in the desktop app.",
	]
		.filter(Boolean)
		.join(" · ");
	const about = ABOUT[provider.provider];
	const hint = (
		<>
			{about && <span className="kb-provider__about">{about}</span>}
			<span className="kb-provider__status" data-status={provider.status}>
				{status}
			</span>
			{provider.note && <span className="kb-provider__coding">{provider.note}</span>}
			{coding && <span className="kb-provider__coding">{coding}</span>}
		</>
	);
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
			<Button variant="subtle" size="sm" onClick={() => setConfirming(true)}>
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
	return (
		<>
			<SettingsRow title={provider.name} hint={hint} control={control} />
			{confirming && (
				<Confirm
					danger
					title={`Disconnect ${provider.name}?`}
					action="Disconnect"
					pending="Disconnecting…"
					onConfirm={() => store.api.disconnectProvider({ provider: provider.provider }).then(onChange)}
					onClose={() => setConfirming(false)}
				>
					Every bot stops using {provider.name} at once, coding runs included. You can connect it again later.
				</Confirm>
			)}
		</>
	);
}
