// 1Password: when a bot needs a login, you approve on your own device and 1Password fills it; neither the bot nor
// KnightCode stores the password. Until the service can connect it, the screen says what works instead.
import type { OnePassword as OnePasswordState } from "@knightcode/bots-protocol";
import { Button } from "../primitives/Button.tsx";
import { useResource, useStore } from "../state/store.ts";
import { SettingsCard, SettingsRow, SettingsSection } from "./parts.tsx";

/** What the row says, and whether it offers Connect: never a button that can only fail. */
export function onePasswordRow(data: OnePasswordState | undefined): { title: string; hint: string; connect: boolean } {
	if (data?.connected)
		return {
			title: `Connected${data.account ? ` · ${data.account}` : ""}`,
			hint: "You approve each login on your own device; nothing is stored here.",
			connect: false,
		};
	if (data?.available === false)
		return {
			title: "Not available yet",
			hint: "1Password lets only partner agent services fill logins for now, so bots cannot use it yet. Add a website login from New item instead: bots fill it without seeing it.",
			connect: false,
		};
	return {
		title: "Not connected",
		hint: "You approve each login on your own device; nothing is stored here.",
		connect: data !== undefined,
	};
}

export function OnePassword() {
	const store = useStore();
	const { data } = useResource("1password", (api) => api.getOnePassword({}));
	const refresh = () => store.reload("1password");
	const row = onePasswordRow(data);
	return (
		<SettingsSection title="1Password">
			<SettingsCard>
				<SettingsRow
					title={row.title}
					hint={row.hint}
					control={
						data?.connected ? (
							<Button variant="subtle" size="sm" onClick={() => void store.api.disconnectOnePassword({}).then(refresh)}>
								Disconnect
							</Button>
						) : row.connect ? (
							<Button variant="subtle" size="sm" onClick={() => void store.api.connectOnePassword({}).then(refresh)}>
								Connect
							</Button>
						) : undefined
					}
				/>
			</SettingsCard>
		</SettingsSection>
	);
}
