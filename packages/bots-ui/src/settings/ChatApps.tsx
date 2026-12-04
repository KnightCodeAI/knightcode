// More chat apps in Settings, Chat apps: Discord, WhatsApp, Microsoft Teams and Google Chat (set up on this site) and
// iMessage (the owner's own Mac, through BlueBubbles). Each links a chat to a bot as Telegram does: pick the bot, get a
// code, send it from the chat. iMessage first takes the server's address and password.
import type { Bot, Channels, ChatAppId } from "@knightcode/bots-protocol";
import { useState } from "react";
import { formatTime } from "../chat/layout.ts";
import { Button } from "../primitives/Button.tsx";
import { Input } from "../primitives/Input.tsx";
import { Select } from "../primitives/Select.tsx";
import { useToast } from "../primitives/Toast.tsx";
import { useStore } from "../state/store.ts";
import { SettingsCard, SettingsRow, SettingsSection } from "./parts.tsx";

/** One section per chat app this site offers. */
export function ChatApps({ data, bots }: { data: Channels; bots: Bot[] }) {
	return (
		<>
			{(data.chatApps ?? []).map((app) =>
				app.id === "imessage" ? (
					<IMessage key={app.id} data={data} bots={bots} how={app.how} />
				) : (
					<SettingsSection
						key={app.id}
						title={app.name}
						hint={`Pick a bot and get a code. ${app.how} It works for 10 minutes.`}
					>
						<SettingsCard>
							<CodeRow app={app.id} name={app.name} bots={bots} />
						</SettingsCard>
					</SettingsSection>
				),
			)}
		</>
	);
}

/** A bot picker, Get code, and the code with its end time. */
function CodeRow({ app, name, bots }: { app: ChatAppId; name: string; bots: Bot[] }) {
	const store = useStore();
	const toast = useToast();
	const [botId, setBotId] = useState<string>();
	const [code, setCode] = useState<{ code: string; expiresAt: number }>();
	const chosen = botId ?? bots[0]?.id;
	if (!chosen) return <SettingsRow title="Make a bot first" />;
	return (
		<>
			<SettingsRow
				title="Bot"
				control={
					<div className="kb-set-inline">
						<Select
							label={`${name} bot`}
							value={chosen}
							onValueChange={(value) => (setBotId(value), setCode(undefined))}
							options={bots.map((bot) => ({ value: bot.id, label: bot.name }))}
						/>
						<Button
							variant="subtle"
							size="sm"
							onClick={() =>
								void store.api
									.createChatAppCode({ app, botId: chosen })
									.then(setCode)
									.catch((error: unknown) =>
										toast({
											text: "No code",
											detail: error instanceof Error ? error.message : "Try again.",
											tone: "error",
										}),
									)
							}
						>
							Get code
						</Button>
					</div>
				}
			/>
			{code && (
				<div className="kb-set-pad">
					<span className="kb-code-chip" data-ref={`${app}-code`}>
						{code.code}
					</span>
					<span className="kb-set-row__hint">Valid until {formatTime(code.expiresAt)}.</span>
				</div>
			)}
		</>
	);
}

/** iMessage: the owner's BlueBubbles server, then codes like the other apps. */
function IMessage({ data, bots, how }: { data: Channels; bots: Bot[]; how: string }) {
	const store = useStore();
	const [url, setUrl] = useState("");
	const [password, setPassword] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const connected = data.imessage;
	const connect = async () => {
		setBusy(true);
		setError(undefined);
		try {
			await store.api.connectIMessage({ url: url.trim(), password });
			setPassword("");
			store.reload("channels");
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "The server could not be connected.");
		} finally {
			setBusy(false);
		}
	};
	return (
		<SettingsSection
			title="iMessage"
			hint={
				connected
					? `Pick a bot and get a code. ${how} It works for 10 minutes.`
					: "iMessage runs through BlueBubbles on your own Mac, signed in to Messages with an Apple ID for your bots. Give its address and password; messages to that Apple ID then reach your bots."
			}
		>
			<SettingsCard>
				{connected ? (
					<>
						<SettingsRow
							title="Your server"
							hint={connected.url}
							control={
								<Button
									variant="subtle"
									size="sm"
									onClick={() => void store.api.disconnectIMessage({}).then(() => store.reload("channels"))}
								>
									Disconnect
								</Button>
							}
						/>
						<CodeRow app="imessage" name="iMessage" bots={bots} />
					</>
				) : (
					<form
						className="kb-set-pad"
						onSubmit={(event) => {
							event.preventDefault();
							void connect();
						}}
					>
						<Input
							aria-label="BlueBubbles server address"
							placeholder="https://your-mac.example.com"
							inputMode="url"
							value={url}
							onChange={(e) => setUrl(e.target.value)}
						/>
						<Input
							aria-label="BlueBubbles server password"
							type="password"
							placeholder="Server password"
							value={password}
							onChange={(e) => setPassword(e.target.value)}
						/>
						<div className="kb-set-inline">
							<Button type="submit" variant="subtle" size="sm" disabled={busy || !url.trim() || !password}>
								{busy ? "Connecting…" : "Connect"}
							</Button>
							{error && (
								<span className="kb-settings__hint" role="alert">
									{error}
								</span>
							)}
						</div>
					</form>
				)}
			</SettingsCard>
		</SettingsSection>
	);
}
