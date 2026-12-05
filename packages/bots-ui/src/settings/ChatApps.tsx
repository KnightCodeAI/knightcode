// More chat apps in Settings, Chat apps: Discord, WhatsApp, Microsoft Teams and Google Chat (set up on this site) and
// iMessage (the owner's own Mac, through BlueBubbles). Each links a chat for all the bots as Telegram does: get a code
// and send it from the chat. iMessage first takes the server's address and password.
import type { Channels, ChatAppId } from "@knightcode/bots-protocol";
import { useState } from "react";
import { formatTime } from "../chat/layout.ts";
import { Button } from "../primitives/Button.tsx";
import { Input } from "../primitives/Input.tsx";
import { useToast } from "../primitives/Toast.tsx";
import { useStore } from "../state/store.ts";
import { SettingsCard, SettingsRow, SettingsSection } from "./parts.tsx";

/** One section per chat app this site offers. */
export function ChatApps({ data }: { data: Channels }) {
	return (
		<>
			{(data.chatApps ?? []).map((app) =>
				app.id === "imessage" ? (
					<IMessage key={app.id} data={data} how={app.how} />
				) : (
					<SettingsSection key={app.id} title={app.name} hint={`Get a code. ${app.how} It works for 10 minutes.`}>
						<SettingsCard>
							<CodeRow app={app.id} />
						</SettingsCard>
					</SettingsSection>
				),
			)}
		</>
	);
}

/** Get code, and the code with its end time. */
function CodeRow({ app }: { app: ChatAppId }) {
	const store = useStore();
	const toast = useToast();
	const [code, setCode] = useState<{ code: string; expiresAt: number }>();
	return (
		<>
			<SettingsRow
				title="Link a chat"
				control={
					<div className="kb-set-inline">
						<Button
							variant="subtle"
							size="sm"
							onClick={() =>
								void store.api
									.createChatAppCode({ app })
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
function IMessage({ data, how }: { data: Channels; how: string }) {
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
					? `Get a code. ${how} It works for 10 minutes.`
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
						<CodeRow app="imessage" />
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
