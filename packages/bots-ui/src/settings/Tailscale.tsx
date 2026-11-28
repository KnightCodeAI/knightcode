// Tailscale: the computer joins your tailnet with an ephemeral, tagged auth key you create, so bots reach private
// services. The key lives in the vault; the node leaves when the computer stops.
import { useState } from "react";
import { Button } from "../primitives/Button.tsx";
import { Input } from "../primitives/Input.tsx";
import { useResource, useStore } from "../state/store.ts";
import { NotLoaded, SettingsCard, SettingsRow, SettingsSection } from "./parts.tsx";

export function Tailscale() {
	const store = useStore();
	const { data, error, reload } = useResource("tailscale", (api) => api.getTailscale({}));
	const [key, setKey] = useState("");
	const [exitNode, setExitNode] = useState("");
	const [joining, setJoining] = useState(false);
	const [failed, setFailed] = useState(false);
	const refresh = () => store.reload("tailscale");
	if (!data) return <NotLoaded error={error} onRetry={reload} />;
	return (
		<SettingsSection title="Tailscale" hint="Use an ephemeral, tagged auth key.">
			<SettingsCard>
				{data.joined ? (
					<SettingsRow
						title="Joined your tailnet"
						hint={data.exitNode ? `Exit node: ${data.exitNode}` : undefined}
						control={
							<Button variant="subtle" size="sm" onClick={() => void store.api.leaveTailscale({}).then(refresh)}>
								Leave
							</Button>
						}
					/>
				) : (
					<form
						className="kb-set-pad"
						onSubmit={(event) => {
							event.preventDefault();
							if (!key || joining) return;
							setJoining(true);
							setFailed(false);
							void store.api
								.joinTailscale({ authKey: key, exitNode: exitNode.trim() || undefined })
								.then(
									() => {
										setKey("");
										refresh();
									},
									() => setFailed(true),
								)
								.finally(() => setJoining(false));
						}}
					>
						<Input
							type="password"
							autoComplete="off"
							aria-label="Tailscale auth key"
							placeholder="tskey-auth-…"
							readOnly={joining}
							value={key}
							onChange={(e) => setKey(e.target.value)}
						/>
						<Input
							aria-label="Exit node"
							placeholder="Exit node (optional)"
							readOnly={joining}
							value={exitNode}
							onChange={(e) => setExitNode(e.target.value)}
						/>
						{failed && (
							<p className="kb-settings__hint kb-set-error" role="alert">
								Could not join the tailnet. Check the auth key, then try again.
							</p>
						)}
						<Button variant="primary" size="sm" type="submit" disabled={!key || joining} className="kb-set-submit">
							{joining ? "Joining…" : "Join"}
						</Button>
					</form>
				)}
			</SettingsCard>
		</SettingsSection>
	);
}
