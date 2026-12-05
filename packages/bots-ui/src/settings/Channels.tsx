// Chat apps: each app is linked once for the whole account, and every bot answers through it. Telegram (send a code to
// the KnightCode Bots Telegram bot), Slack (install, then link DMs, or a channel with a code sent mentioning the app
// there), Discord, WhatsApp, Teams, Google Chat and iMessage (ChatApps). Each linked conversation goes to the bot each
// message is for (by name, or the router's pick), or stays pinned to one bot; group conversations have a listening
// mode and rules. The account has one email address its bots all send from; the model that routes is chosen here.
import type { Bot, ChannelLink, ModelRef } from "@knightcode/bots-protocol";
import { Copy, Trash2, X } from "../icons/index.ts";
import { useState } from "react";
import { ModelPicker, modelKey, useModels } from "../bot/ModelPicker.tsx";
import { formatTime } from "../chat/layout.ts";
import { Button } from "../primitives/Button.tsx";
import { Input } from "../primitives/Input.tsx";
import { Select } from "../primitives/Select.tsx";
import { useBots, useResource, useStore } from "../state/store.ts";
import { ChatApps } from "./ChatApps.tsx";
import { NotLoaded, SettingsCard, SettingsRow, SettingsSection } from "./parts.tsx";
/** Each linked conversation's app, as the list names it. */
const CHANNEL_NAMES: Record<ChannelLink["channel"], string> = {
	telegram: "Telegram",
	slack: "Slack",
	email: "Email",
	discord: "Discord",
	whatsapp: "WhatsApp",
	teams: "Teams",
	googlechat: "Google Chat",
	imessage: "iMessage",
};

export function Channels() {
	const store = useStore();
	const { data, error, reload } = useResource("channels", (api) => api.getChannels({}));
	const { data: bots } = useBots();
	const active = (bots?.bots ?? []).filter((b) => !b.archived);
	const [code, setCode] = useState<{ code: string; expiresAt: number }>();
	const [slackCode, setSlackCode] = useState<{ code: string; expiresAt: number }>();
	const refresh = () => store.reload("channels");
	const name = (botId: string) => (bots?.bots ?? []).find((b) => b.id === botId)?.name ?? botId;
	if (!data) return <NotLoaded error={error} onRetry={reload} />;
	return (
		<>
			<SettingsSection
				title="How messages find a bot"
				hint='Each app is linked once, and all your bots answer through it. Name a bot to reach it ("Ada, ..." or "@Ada"); otherwise each message goes to the bot it is for. Pin a conversation below to keep it with one bot.'
			>
				<RouterModel bots={active} />
			</SettingsSection>
			<SettingsSection
				title="Email"
				hint="Your bots share one address. Each sends under its own name, a reply goes back to the bot that wrote, and new mail goes to the bot it is for."
			>
				<SettingsCard>
					{data.address ? (
						<SettingsRow
							title="Your bots' address"
							hint={<Address address={data.address} />}
							control={<CopyButton text={data.address} />}
						/>
					) : (
						<SettingsRow
							title="No address yet"
							hint="Choose your handle in Settings, Account: your address is your handle at the bots' mail domain."
						/>
					)}
					{data.addresses.length > 0 && (
						<details className="kb-set-pad kb-set-older">
							<summary className="kb-set-row__hint">Older bot addresses (still delivered to their bot)</summary>
							{data.addresses.map((a) => (
								<SettingsRow
									key={a.address}
									title={a.name ?? name(a.botId)}
									hint={<Address address={a.address} />}
									control={<CopyButton text={a.address} />}
								/>
							))}
						</details>
					)}
				</SettingsCard>
			</SettingsSection>
			<SettingsSection
				title="Telegram"
				hint="Get a code and send it to the KnightCode Bots Telegram bot within 10 minutes."
			>
				<SettingsCard>
					<SettingsRow
						title="Link a chat"
						control={
							<Button variant="subtle" size="sm" onClick={() => void store.api.createTelegramCode({}).then(setCode)}>
								Get code
							</Button>
						}
					/>
					{code && (
						<div className="kb-set-pad">
							<span className="kb-code-chip" data-ref="telegram-code">
								{code.code}
							</span>
							<span className="kb-set-row__hint">Valid until {formatTime(code.expiresAt)}.</span>
						</div>
					)}
				</SettingsCard>
			</SettingsSection>
			<SettingsSection title="Slack">
				<SettingsCard>
					<SettingsRow
						title={data.slackInstalled ? "Installed in your workspace" : "Not installed"}
						hint={data.slackInstalled ? "Reinstall once to have each bot answer under its own name." : undefined}
						control={
							<Button
								variant="subtle"
								size="sm"
								onClick={() => void store.api.slackInstall({}).then((r) => window.open(r.url, "_blank", "noopener"))}
							>
								{data.slackInstalled ? "Reinstall" : "Add to Slack"}
							</Button>
						}
					/>
					{data.slackInstalled && (
						<SettingsRow
							title="Your direct messages"
							hint="Your DMs with the app reach your bots."
							control={
								<Button variant="subtle" size="sm" onClick={() => void store.api.linkSlackDms({}).then(refresh)}>
									Link DMs
								</Button>
							}
						/>
					)}
					{data.slackInstalled && (
						<SettingsRow
							title="A channel"
							hint="Get a code, then mention the app with it in the channel, within 10 minutes."
							control={
								<Button
									variant="subtle"
									size="sm"
									onClick={() => void store.api.createSlackChannelCode({}).then(setSlackCode)}
								>
									Get code
								</Button>
							}
						/>
					)}
					{slackCode && (
						<div className="kb-set-pad">
							<span className="kb-code-chip" data-ref="slack-code">
								{slackCode.code}
							</span>
							<span className="kb-set-row__hint">Valid until {formatTime(slackCode.expiresAt)}.</span>
						</div>
					)}
				</SettingsCard>
			</SettingsSection>
			<ChatApps data={data} />
			{data.links.length > 0 && (
				<SettingsSection title="Linked conversations">
					<SettingsCard>
						{data.links.map((link) => (
							<LinkRow
								key={link.id}
								link={link}
								bots={active}
								botName={link.botId ? name(link.botId) : undefined}
								onChange={refresh}
							/>
						))}
					</SettingsCard>
				</SettingsSection>
			)}
		</>
	);
}

/** An address that may break before the "@", never inside the handle. */
function Address({ address }: { address: string }) {
	const [local, ...domain] = address.split("@");
	return (
		<span className="kb-set-address">
			<span className="kb-set-address__part">{local}</span>
			<wbr />
			<span className="kb-set-address__part">@{domain.join("@")}</span>
		</span>
	);
}

function CopyButton({ text }: { text: string }) {
	return (
		<button
			type="button"
			className="kb-hover-actions__button"
			aria-label={`Copy ${text}`}
			title="Copy address"
			onClick={() => void navigator.clipboard?.writeText(text)}
		>
			<Copy size={14} />
		</button>
	);
}

/** The model that picks a bot for a message naming none: the owner's choice, else the main bot's own model. */
function RouterModel({ bots }: { bots: Bot[] }) {
	const store = useStore();
	const models = useModels();
	const { data: account } = useResource("account", (api) => api.getAccount({}));
	const current = account?.helperModels.router;
	const main = bots.find((bot) => bot.main) ?? bots[0];
	const option = current ? models.find((model) => modelKey(model) === modelKey(current)) : undefined;
	const save = async (router: ModelRef | undefined) => {
		const { router: _, ...others } = account?.helperModels ?? {};
		await store.api.updateAccount({ helperModels: router ? { ...others, router } : others });
		store.reload("account");
	};
	return (
		<SettingsCard>
			<SettingsRow
				title="Model that picks the bot"
				hint={
					current
						? `${option?.name ?? current.modelId}. A message naming no bot is read against what each bot is for; when it is unsure, ${main?.name ?? "your main bot"} answers.`
						: `${main ? `${main.name}'s own model` : "Your main bot's model"}. A small, fast model is enough; when it is unsure, ${main?.name ?? "your main bot"} answers.`
				}
				control={
					models.length > 0 ? (
						<span className="kb-backup__actions">
							<ModelPicker
								label="Model that picks the bot"
								placeholder={current ? "Change" : "Choose a model"}
								value={null}
								onChange={(picked) => picked && void save({ provider: picked.provider, modelId: picked.modelId })}
							/>
							{current && (
								<button
									type="button"
									className="kb-hover-actions__button"
									aria-label="Use the main bot's model to pick the bot"
									onClick={() => void save(undefined)}
								>
									<X size={14} />
								</button>
							)}
						</span>
					) : undefined
				}
			/>
		</SettingsCard>
	);
}

/** The choice of no pinned bot: every message goes to the bot it is for. */
const ANY_BOT = "any";

function LinkRow({
	link,
	bots,
	botName,
	onChange,
}: {
	link: ChannelLink;
	bots: Bot[];
	botName: string | undefined;
	onChange: () => void;
}) {
	const store = useStore();
	const [rules, setRules] = useState(link.rules ?? "");
	const channel = CHANNEL_NAMES[link.channel];
	// A pinned bot that was archived still shows, so the pin can be seen and changed.
	const choices =
		link.botId && !bots.some((bot) => bot.id === link.botId)
			? [...bots, { id: link.botId, name: botName ?? link.botId }]
			: bots;
	return (
		<div className="kb-set-pad kb-link-row">
			<SettingsRow
				title={`${channel} · ${link.label}`}
				hint={link.botId ? `Pinned to ${botName ?? "a bot"}` : "Each message goes to the bot it is for"}
				control={
					<div className="kb-set-inline">
						<Select
							label={`${channel} ${link.label} answered by`}
							value={link.botId ?? ANY_BOT}
							onValueChange={(value) =>
								void store.api
									.updateChannelLink({ id: link.id, botId: value === ANY_BOT ? null : value })
									.then(onChange)
							}
							options={[
								{ value: ANY_BOT, label: "Any bot" },
								...choices.map((bot) => ({ value: bot.id, label: `Only ${bot.name}` })),
							]}
						/>
						{link.mode && (
							<Select
								label={`${channel} ${link.label} mode`}
								value={link.mode}
								onValueChange={(mode) =>
									void store.api.updateChannelLink({ id: link.id, mode: mode as ChannelLink["mode"] }).then(onChange)
								}
								options={[
									{ value: "mentions", label: "Mentions only" },
									{ value: "listen", label: "Listen" },
								]}
							/>
						)}
						<button
							type="button"
							className="kb-hover-actions__button"
							aria-label={`Remove ${channel} ${link.label}`}
							onClick={() => void store.api.deleteChannelLink({ id: link.id }).then(onChange)}
						>
							<Trash2 size={14} />
						</button>
					</div>
				}
			/>
			{link.mode && (
				<Input
					aria-label={`${channel} ${link.label} room rules`}
					placeholder="Room rules in plain words (optional)"
					value={rules}
					onChange={(e) => setRules(e.target.value)}
					onBlur={() =>
						rules !== (link.rules ?? "") && void store.api.updateChannelLink({ id: link.id, rules }).then(onChange)
					}
				/>
			)}
		</div>
	);
}
